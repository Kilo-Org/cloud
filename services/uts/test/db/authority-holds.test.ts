import { randomBytes, randomUUID } from 'node:crypto';
import type {
  AccountImportRequest,
  AuthorityHoldPrepare,
  AuthorityHoldReference,
} from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { StatementFeedEntriesSchema } from '../../src/revocation/entries';
import { type SubjectStore, type SyncRow, identityStoreSubjects } from '../../src/subjects/store';
import { TestDatabase, insertGatePass } from './harness';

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
  subjects = identityStoreSubjects(new IdentityStore(await db.connect('uts_app_a')));
  importer = identityStoreSubjects(new IdentityStore(await db.connect('uts_import')));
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
  return (await pat.query('SELECT 1 FROM uts.lookup_pat($1)', [hash])).rowCount === 1;
}

type EmailEffect = Extract<AuthorityHoldPrepare['effects'][number], { kind: 'email' }>;

function changeEmail(subject: string, primary_email: string, source_version: number): EmailEffect {
  return {
    kind: 'email',
    body: { operation_id: randomUUID(), actor, subject, source_version, primary_email },
  } as const;
}

async function deliverEmail(body: EmailEffect['body'], revokeEmailAccess = true) {
  return await subjects.syncPrimaryEmail({
    ...caller,
    operationId: body.operation_id,
    actor: body.actor,
    sourceVersion: body.source_version,
    subject: body.subject,
    primaryEmail: body.primary_email,
    revokeEmailAccess,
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
  await expect(
    app.query(
      `UPDATE uts.authority_hold_effects SET settled_result = '{"outcome":"applied","feed_entries":[]}'
       WHERE operation_id = $1`,
      [block.body.operation_id]
    )
  ).rejects.toMatchObject({ code: '23514' });
  await expect(
    app.query('UPDATE uts.authority_holds SET applied_count = 1 WHERE intent_id = $1', [
      ref.intent_id,
    ])
  ).rejects.toMatchObject({ code: '23514' });
  await expect(
    app.query(
      `UPDATE uts.authority_holds AS hold SET saved_status = 'blocked', saved_blocked_at = account.blocked_at
       FROM uts.accounts AS account WHERE hold.intent_id = $1 AND account.id = hold.subject`,
      [ref.intent_id]
    )
  ).rejects.toThrow('a held account status can change only through its next authority effect');
  expect(await workingPat(hash)).toBe(false);
  const attempt = await owner.query(
    `SELECT outcome FROM uts.sign_in_with_method('development', 'google', $1, $2, true, NULL, 'oauth',
      $3, NULL, NULL, NULL, NULL, NULL, $4)`,
    [
      fixture.verified_identities[0].provider_subject,
      fixture.primary_email,
      randomBytes(32),
      `uts_${'b'.repeat(26)}`,
    ]
  );
  expect(attempt.rows).toEqual([{ outcome: 'account_blocked' }]);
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
  await expect(deliverEmail(email.body, false)).rejects.toMatchObject({ sqlState: '40001' });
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
  await app.query('BEGIN');
  try {
    await app.query(
      `UPDATE uts.authority_hold_effects SET settled_result = '{"outcome":"applied","feed_entries":[]}'
       WHERE operation_id = $1`,
      [block.body.operation_id]
    );
    await expect(
      app.query('SET CONSTRAINTS uts.authority_hold_effects_guard_revoke_result IMMEDIATE')
    ).rejects.toMatchObject({ constraint: 'authority_hold_effects_guard_revoke_result' });
  } finally {
    await app.query('ROLLBACK');
  }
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

it('fences an absent-account import without pretending an absent membership was applied', async () => {
  const request = snapshot();
  const subject = request.app_user_id;
  const membership = {
    kind: 'membership',
    body: {
      operation_id: randomUUID(),
      subject,
      actor,
      source_version: 9,
      app_organization_id: randomUUID(),
      role: 'member',
    },
  } as const;
  const batch = {
    intent_id: randomUUID(),
    subject,
    predecessor_version: 8,
    mutation_digest,
    effects: [membership],
  };
  expect(await prepare(batch)).toEqual({ outcome: 'refused', error: 'membership_not_ready' });
  const deletion = {
    kind: 'revoke',
    body: {
      operation_id: randomUUID(),
      subject,
      actor,
      source_version: 9,
      reason: 'account_deleted',
    },
  } as const;
  const held = await heldReference({ ...batch, intent_id: randomUUID(), effects: [deletion] });
  await expect(
    importer.importAccount({ ...caller, rpId: 'localhost', request })
  ).rejects.toMatchObject({ sqlState: '40001' });
  expect(
    await subjects.applyOperation({
      ...caller,
      operation: 'revoke',
      operationId: deletion.body.operation_id,
      reason: deletion.body.reason,
      sourceVersion: 9,
      subject,
      actor,
    })
  ).toMatchObject({ outcome: 'no_subject' });
  expect(await act('commit', held)).toMatchObject({ outcome: 'committed', applied_count: 1 });
  expect(await importer.importAccount({ ...caller, rpId: 'localhost', request })).toEqual({
    outcome: 'refused',
    error: 'deleted',
  });
});

it('does not commit a stale membership removal or change the newer access', async () => {
  const { subject, hash } = await subjectFixture();
  const org = randomUUID();
  const membership = {
    kind: 'membership',
    body: {
      operation_id: randomUUID(),
      subject,
      actor,
      source_version: 9,
      app_organization_id: org,
      role: null,
    },
  } as const;
  const batch = {
    intent_id: randomUUID(),
    subject,
    predecessor_version: 8,
    mutation_digest,
    effects: [membership],
  };
  await owner.query(
    "INSERT INTO uts.org_memberships (org_id, account_id, role, event_version) VALUES ($1, $2, 'member', 10)",
    [org, subject]
  );
  expect(await prepare(batch)).toEqual({ outcome: 'refused', error: 'version_conflict' });
  expect(await workingPat(hash)).toBe(true);
  const current = (orgId: string) =>
    owner.query(
      'SELECT status, event_version FROM uts.org_memberships WHERE org_id = $1 AND account_id = $2',
      [orgId, subject]
    );
  expect((await current(org)).rows).toEqual([{ status: 'active', event_version: 10n }]);

  const racingOrg = randomUUID();
  await owner.query(
    "INSERT INTO uts.org_memberships (org_id, account_id, role, event_version) VALUES ($1, $2, 'member', 8)",
    [racingOrg, subject]
  );
  const ref = await heldReference({
    ...batch,
    effects: [
      {
        ...membership,
        body: { ...membership.body, app_organization_id: racingOrg },
      },
    ],
  });
  await owner.query(
    'UPDATE uts.org_memberships SET event_version = 10 WHERE org_id = $1 AND account_id = $2',
    [racingOrg, subject]
  );
  await expect(
    subjects.syncMembership({
      ...caller,
      subject,
      actor,
      orgId: racingOrg,
      role: null,
      operationId: membership.body.operation_id,
      sourceVersion: membership.body.source_version,
    })
  ).rejects.toMatchObject({ sqlState: '40001' });
  expect(await act('commit', ref)).toEqual({ outcome: 'refused', error: 'effects_pending' });
  expect(await act('status', ref)).toMatchObject({ outcome: 'prepared', applied_count: 0 });
  expect((await current(racingOrg)).rows).toEqual([{ status: 'active', event_version: 10n }]);
  expect(await workingPat(hash)).toBe(false);
  expect(await act('abort', ref)).toMatchObject({ outcome: 'aborted', applied_count: 0 });
  expect(await workingPat(hash)).toBe(true);
});

it('lets unknown-method sign-in finish while a held mailbox move waits on the address lock', async () => {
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
    const refused = await signin.query(
      "SELECT outcome FROM uts.settle_new_method('development', 'github', $1, $2, true, NULL, $3)",
      [randomUUID(), primary_email, 'uts_abcdefghijklmnopqrstuvwxyz']
    );
    expect(refused.rows).toEqual([{ outcome: 'account_blocked' }]);
    await signin.query('COMMIT');
    expect(await pending).toMatchObject({ outcome: 'applied' });
    expect(await act('commit', ref)).toMatchObject({ outcome: 'committed', applied_count: 1 });
  } finally {
    await signin.query('ROLLBACK');
    await pending?.catch(() => undefined);
  }
});
