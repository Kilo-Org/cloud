import { describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { identityStoreSandboxGrants } from '../../src/sandbox/store';
import { StatementFeedEntriesSchema } from '../../src/revocation/entries';
import { TestDatabase } from './harness';

const account = 'sandbox-differential';
const environment = 'development';
const scopes = ['kilo-api:profile.read', 'kilo-gateway:inference'];

async function capture(
  issueArm: 'legacy' | 'drizzle',
  endArms: ['legacy' | 'drizzle', 'legacy' | 'drizzle']
) {
  const db = await TestDatabase.create();
  try {
    const owner = await db.connectAsOwner();
    await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
      account,
      'sandbox-differential@example.test',
    ]);
    const app = await db.connect('uts_app_a');
    const peer = await db.connect('uts_app_b');
    const current = identityStoreSandboxGrants(new IdentityStore(app));
    const binding = {
      accountId: account,
      orgId: null,
      sessionId: 'sandbox-differential:7',
      authorizationId: 'authorization-7',
      allocationId: 'allocation-7',
      scopes,
      ttlSeconds: 600,
      requestedAt: new Date(),
    };
    async function issue(input: typeof binding) {
      if (issueArm === 'drizzle') return current.issue(input);
      const {
        rows: [row],
      } = await app.query<{ outcome: string; grant_id: string; expires_at: number }>(
        'SELECT * FROM uts.issue_sandbox_grant($1,$2,$3,$4,$5,$6,$7,$8)',
        [
          input.accountId,
          input.orgId,
          input.sessionId,
          input.authorizationId,
          input.allocationId,
          input.scopes,
          input.ttlSeconds,
          input.requestedAt,
        ]
      );
      return row.outcome === 'issued' || row.outcome === 'existing'
        ? { outcome: row.outcome, grantId: row.grant_id, expiresAt: row.expires_at }
        : { outcome: row.outcome };
    }
    const first = await issue(binding);
    expect(first.outcome).toBe('issued');
    if (first.grantId === undefined || first.expiresAt === undefined)
      throw new Error('Missing issued grant');
    expect(await issue(binding)).toEqual({ ...first, outcome: 'existing' });
    expect(await issue({ ...binding, allocationId: 'other-allocation' })).toEqual({
      outcome: 'session_conflict',
    });
    const input = { grantId: first.grantId, scope: scopes[0] };
    if (issueArm === 'drizzle') {
      const result = await current.mint(input);
      expect(result).toMatchObject({
        outcome: 'issued',
        accountId: account,
        orgId: null,
        grantId: first.grantId,
      });
      if (result.outcome !== 'issued') throw new Error('Expected minted token');
      expect(result.expiresAt - result.issuedAt).toBe(300);
    } else {
      const {
        rows: [result],
      } = await app.query<{ issued_at: number; expires_at: number }>(
        'SELECT * FROM uts.mint_sandbox_token($1,$2)',
        [input.grantId, input.scope]
      );
      expect(result).toMatchObject({
        outcome: 'issued',
        account_id: account,
        org_id: null,
        grant_id: first.grantId,
      });
      expect(result.expires_at - result.issued_at).toBe(300);
    }
    const endInput = {
      environment,
      sessionId: binding.sessionId,
      authorizationId: binding.authorizationId,
      allocationId: binding.allocationId,
    };
    const observer = await db.connectAsOwner();
    const [firstPid, secondPid] = await Promise.all(
      [app, peer].map(client => client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
    );
    await owner.query('BEGIN');
    await owner.query('SELECT uts.lock_sandbox_session($1)', [binding.sessionId]);
    const pending = Promise.all(
      endArms.map(async (arm, i) => {
        const connection = i === 0 ? app : peer;
        if (arm === 'drizzle')
          return identityStoreSandboxGrants(new IdentityStore(connection)).end(endInput);
        const {
          rows: [row],
        } = await connection.query<{ entries: unknown }>(
          'SELECT uts.end_sandbox_grant($1,$2,$3,$4) AS entries',
          [environment, endInput.sessionId, endInput.authorizationId, endInput.allocationId]
        );
        return StatementFeedEntriesSchema.parse(row.entries);
      })
    );
    try {
      await expect
        .poll(
          async () => {
            const {
              rows: [row],
            } = await observer.query<{ waiting: number }>(
              `SELECT count(*)::int AS waiting FROM pg_locks
           WHERE NOT granted AND locktype = 'advisory' AND pid IN ($1, $2)`,
              [firstPid.rows[0].pid, secondPid.rows[0].pid]
            );
            return row.waiting;
          },
          { timeout: 750, interval: 10 }
        )
        .toBe(2);
    } finally {
      await owner.query('ROLLBACK');
    }
    const replies = await pending;
    expect(replies[0]).toHaveLength(1);
    expect(replies[1]).toEqual(replies[0]);
    expect(replies[0]?.[0]).toMatchObject({
      kind: 'sandbox_grant',
      id: first.grantId,
      expiresAt: (first.expiresAt + 600) * 1000,
    });
    expect(await issue(binding)).toEqual({ outcome: 'session_conflict' });
    const next = await issue({
      ...binding,
      sessionId: 'sandbox-differential:8',
      authorizationId: 'authorization-8',
      allocationId: 'allocation-8',
    });
    expect(next.outcome).toBe('issued');
    expect(next.grantId).not.toBe(first.grantId);

    const grants = await owner.query(
      `SELECT sandbox_session_id, account_id, org_id, authorization_id, allocation_id,
      allowed_scopes, status, ended_at IS NOT NULL AS ended,
      extract(epoch FROM expires_at - date_trunc('second', created_at)) BETWEEN 600 AND 601 AS lifetime_bounded
      FROM uts.sandbox_grants WHERE account_id = $1 ORDER BY sandbox_session_id`,
      [account]
    );
    const retired = await owner.query(
      `SELECT sandbox_session_id, authorization_id, allocation_id
      FROM uts.retired_sandbox_sessions WHERE sandbox_session_id = $1`,
      [binding.sessionId]
    );
    const feed = await owner.query(
      `SELECT kind, revoked_before IS NULL AS no_cutoff,
      extract(epoch FROM r.feed_expires_at - g.expires_at)::int AS padding
      FROM uts.revocations r JOIN uts.sandbox_grants g ON r.subject_id = g.id::text
      WHERE g.account_id = $1`,
      [account]
    );
    const audit = await owner.query(
      `SELECT event_type, event->'data'->'actor' AS actor,
      event->'data'->>'outcome' AS outcome, event->'data'->'attributes'->>'reason' AS reason,
      event->'data'->'attributes'->>'grantId' = $2 AS bound
      FROM uts.audit_events WHERE account_id = $1`,
      [account, first.grantId]
    );
    expect(grants.rowCount).toBe(2);
    expect(grants.rows).toMatchObject([
      { status: 'ended', lifetime_bounded: true },
      { status: 'active', lifetime_bounded: true },
    ]);
    expect(retired.rowCount).toBe(1);
    expect(feed.rowCount).toBe(1);
    expect(audit.rowCount).toBe(1);
    return { grants: grants.rows, retired: retired.rows, feed: feed.rows, audit: audit.rows };
  } finally {
    await db.drop();
  }
}

describe('sandbox persistence across store generations', () => {
  it('retires one allocation once under old, new and mixed concurrent calls', async () => {
    const old = await capture('legacy', ['legacy', 'legacy']);
    expect(await capture('legacy', ['legacy', 'legacy'])).toEqual(old);
    expect(await capture('drizzle', ['drizzle', 'drizzle'])).toEqual(old);
    expect(await capture('drizzle', ['legacy', 'drizzle'])).toEqual(old);
    expect(await capture('legacy', ['drizzle', 'legacy'])).toEqual(old);
  });
});
