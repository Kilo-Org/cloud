import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AuditEventSchema } from '@kilocode/sts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { IdentityStore } from '../../src/db/client';
import { openBrowserTierAGatePass } from '../../src/signin/gates-store';
import { TestDatabase, insertAccount, insertGatePass, waitForLockWaiters } from './harness';

/**
 * Real-PostgreSQL verification of the consolidated Tier A gate-opening statement: its row locks,
 * code consumption and attempt accounting, gate-pass email proof binding, refusal paths, and
 * jsonb_set audit payload. Every store statement executes as `uts_app_a` through the migrated
 * schema's triggers, constraints, and column grants.
 */

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;

const ENVIRONMENT = 'development' as const;

const sha256 = (value: string) => createHash('sha256').update(value).digest();

const AuditRowSchema = z.object({ event_type: z.string(), event: z.unknown() });

async function auditRows(accountId: string) {
  const result = await owner.query(
    'SELECT event_type, event FROM uts.audit_events WHERE account_id = $1 ORDER BY id',
    [accountId]
  );
  return result.rows.map(row => {
    const parsed = AuditRowSchema.parse(row);
    return { type: parsed.event_type, event: AuditEventSchema.parse(parsed.event) };
  });
}

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
});
afterAll(() => db?.drop());

/** Counts SQL statements sent over `client` while `work` runs, excluding transaction delimiters. */
async function countStatements<T>(client: pg.Client, work: () => Promise<T>): Promise<[T, number]> {
  const original = client.query.bind(client);
  let count = 0;
  const wrapped = ((...args: unknown[]) => {
    const first = args[0];
    const text =
      typeof first === 'string'
        ? first
        : typeof first === 'object' && first !== null && 'text' in first
          ? String((first as { text: unknown }).text)
          : '';
    if (!/^\s*(begin|commit|rollback)\b/i.test(text)) count += 1;
    return (original as (...callArgs: unknown[]) => unknown)(...args);
  }) as typeof client.query;
  client.query = wrapped;
  try {
    const result = await work();
    return [result, count];
  } finally {
    client.query = original;
  }
}

async function seedSession(
  accountId: string,
  options: { authMinutesAgo?: number; amr?: string } = {}
) {
  const tokenHash = sha256(randomBytes(32).toString('base64url'));
  const { rows } = await owner.query<{ id: string }>(
    `INSERT INTO uts.browser_sessions
       (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
     VALUES ($1, $2, now() - make_interval(mins => $3), $4::uts.auth_method[],
             now() + interval '14 days', now() + interval '29 days')
     RETURNING id`,
    [accountId, tokenHash, options.authMinutesAgo ?? 0, options.amr ?? '{passkey}']
  );
  return { id: rows[0].id, tokenHash };
}

async function seedCode(
  accountId: string,
  address: 'current' | 'new',
  options: { emailHash?: Buffer; codeHash?: Buffer; attempts?: number } = {}
) {
  const emailHash = options.emailHash ?? randomBytes(32);
  const codeHash = options.codeHash ?? randomBytes(32);
  const { rows } = await owner.query<{ id: string }>(
    `INSERT INTO uts.email_codes
       (purpose, email_hash, account_id, address, code_hash, attempts, expires_at)
     VALUES ('tier_a', $1, $2, $3, $4, $5, now() + interval '10 minutes')
     RETURNING id`,
    [emailHash, accountId, address, codeHash, options.attempts ?? 0]
  );
  return { id: rows[0].id, emailHash, codeHash };
}

async function seedPasskey(accountId: string) {
  const gatePassId = await insertGatePass(owner, accountId, 'passkey_add');
  const { rows } = await owner.query<{ id: string }>(
    `INSERT INTO uts.passkey_credentials
        (account_id, credential_id, public_key, backup_eligible, backed_up, rp_id, name,
         user_handle, gate_pass_id)
     VALUES ($1, $2, $3, true, false, 'example.test', 'Key', $4, $5)
     RETURNING id`,
    [accountId, randomBytes(32), randomBytes(65), randomBytes(32), gatePassId]
  );
  return rows[0].id;
}

async function seedRecentMethod(accountId: string) {
  await owner.query(
    `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email)
      VALUES ($1, 'google', $2, $3)`,
    [accountId, `subject_${randomUUID()}`, `${randomBytes(4).toString('hex')}@example.test`]
  );
}

type GateInput = Omit<
  Parameters<typeof openBrowserTierAGatePass>[1],
  'environment' | 'sessionTokenHash'
>;

async function openGate(sessionTokenHash: Buffer, input: GateInput) {
  return new IdentityStore(app).transaction(tx =>
    openBrowserTierAGatePass(tx, { environment: ENVIRONMENT, sessionTokenHash, ...input })
  );
}

describe('openBrowserTierAGatePass against PostgreSQL', () => {
  it.each([
    ['passkey_add', true],
    ['method_add', true],
    ['method_remove', false],
  ] as const)(
    'opens %s with one CTE, consuming the code and binding email_proof_id=%s',
    async (action, bindsEmailProof) => {
      const accountId = await insertAccount(owner);
      const session = await seedSession(accountId);
      const code = await seedCode(accountId, 'current');

      const [opened, queries] = await countStatements(app, () =>
        openGate(session.tokenHash, {
          action,
          emailHash: code.emailHash,
          codeHash: code.codeHash,
          newEmailHash: null,
          newCodeHash: null,
        })
      );
      expect(queries).toBe(2);
      expect(opened.outcome).toBe('opened');
      if (opened.outcome !== 'opened') throw new Error('expected opened gate pass');

      const pass = await owner.query<{
        action: string;
        tier: string;
        satisfied_by: string[];
        email_proof_id: string | null;
        status: string;
      }>(
        `SELECT action, tier, satisfied_by::text[] AS satisfied_by, email_proof_id, status
         FROM uts.gate_passes WHERE id = $1`,
        [opened.gatePassId]
      );
      expect(pass.rows).toEqual([
        {
          action,
          tier: 'a',
          satisfied_by: ['recent_sign_in', 'email_code'],
          email_proof_id: bindsEmailProof ? code.id : null,
          status: 'open',
        },
      ]);

      const consumed = await owner.query<{
        attempts: number;
        status: string;
        consumed: boolean;
      }>(
        `SELECT attempts, status, consumed_at IS NOT NULL AS consumed
         FROM uts.email_codes WHERE id = $1`,
        [code.id]
      );
      expect(consumed.rows).toEqual([{ attempts: 0, status: 'consumed', consumed: true }]);

      const audits = await auditRows(accountId);
      expect(audits).toHaveLength(1);
      expect(audits[0].type).toBe('ai.kilo.uts.gate.passed');
      expect(audits[0].event.data).toMatchObject({
        classUid: 3001,
        activityId: 99,
        outcome: 'success',
        actor: { kind: 'user', id: accountId },
        attributes: {
          gatePassId: opened.gatePassId,
          action,
          tier: 'a',
          gateChecks: ['recent_sign_in', 'email_code'],
          sessionId: session.id,
        },
      });
    }
  );

  it.each(['current', 'new'] as const)(
    'locks both email_change codes (blocked on %s), consumes both, and nulls email_proof_id',
    async blocked => {
      const accountId = await insertAccount(owner);
      const session = await seedSession(accountId);
      const current = await seedCode(accountId, 'current');
      const next = await seedCode(accountId, 'new');
      const blockedCode = blocked === 'current' ? current : next;

      const blocker = await db.connectAsOwner();
      try {
        const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
          .rows[0].pid;
        await blocker.query('BEGIN');
        await blocker.query('SELECT id FROM uts.email_codes WHERE id = $1 FOR UPDATE', [
          blockedCode.id,
        ]);

        const opening = new IdentityStore(app).transaction(tx =>
          openBrowserTierAGatePass(tx, {
            environment: ENVIRONMENT,
            sessionTokenHash: session.tokenHash,
            action: 'email_change',
            emailHash: current.emailHash,
            codeHash: current.codeHash,
            newEmailHash: next.emailHash,
            newCodeHash: next.codeHash,
          })
        );
        await waitForLockWaiters(owner, blockerPid, 1);
        await blocker.query('COMMIT');
        const opened = await opening;
        expect(opened.outcome).toBe('opened');
        if (opened.outcome !== 'opened') throw new Error('expected opened gate pass');

        const pass = await owner.query<{
          satisfied_by: string[];
          email_proof_id: string | null;
          action: string;
        }>(
          `SELECT action, satisfied_by::text[] AS satisfied_by, email_proof_id
           FROM uts.gate_passes WHERE id = $1`,
          [opened.gatePassId]
        );
        expect(pass.rows).toEqual([
          {
            action: 'email_change',
            satisfied_by: ['recent_sign_in', 'email_code', 'email_code_new'],
            email_proof_id: null,
          },
        ]);

        const codes = await owner.query<{
          id: string;
          address: string;
          attempts: number;
          status: string;
          consumed: boolean;
        }>(
          `SELECT id, address, attempts, status, consumed_at IS NOT NULL AS consumed
           FROM uts.email_codes WHERE account_id = $1 ORDER BY address`,
          [accountId]
        );
        expect(codes.rows).toEqual([
          { id: current.id, address: 'current', attempts: 0, status: 'consumed', consumed: true },
          { id: next.id, address: 'new', attempts: 0, status: 'consumed', consumed: true },
        ]);

        const audits = await auditRows(accountId);
        expect(audits).toHaveLength(1);
        expect(audits[0].type).toBe('ai.kilo.uts.gate.passed');
        expect(audits[0].event.data).toMatchObject({
          outcome: 'success',
          actor: { kind: 'user', id: accountId },
          attributes: {
            gatePassId: opened.gatePassId,
            action: 'email_change',
            tier: 'a',
            gateChecks: ['recent_sign_in', 'email_code', 'email_code_new'],
            sessionId: session.id,
          },
        });
      } finally {
        await blocker.end();
      }
    }
  );

  it('refuses gate_required in the CTE without consuming the code and audits the refusal', async () => {
    const accountId = await insertAccount(owner);
    const session = await seedSession(accountId, { amr: '{email_code}' });
    await seedPasskey(accountId);
    const code = await seedCode(accountId, 'current');

    const [opened, queries] = await countStatements(app, () =>
      openGate(session.tokenHash, {
        action: 'passkey_add',
        emailHash: code.emailHash,
        codeHash: code.codeHash,
        newEmailHash: null,
        newCodeHash: null,
      })
    );
    expect(opened).toEqual({ outcome: 'gate_required' });
    expect(queries).toBe(4);

    const codes = await owner.query<{
      attempts: number;
      status: string;
      consumed: boolean;
    }>(
      `SELECT attempts, status, consumed_at IS NOT NULL AS consumed
       FROM uts.email_codes WHERE id = $1`,
      [code.id]
    );
    expect(codes.rows).toEqual([{ attempts: 0, status: 'pending', consumed: false }]);

    const passes = await owner.query(
      'SELECT 1 FROM uts.gate_passes WHERE browser_session_id = $1',
      [session.id]
    );
    expect(passes.rows).toEqual([]);

    const audits = await auditRows(accountId);
    expect(audits.map(row => row.type)).toEqual(['ai.kilo.uts.gate.refused']);
    expect(audits[0].event.data).toMatchObject({
      outcome: 'denied',
      outcomeDetail: 'strongest-method sign-in required',
      attributes: { action: 'passkey_add', tier: 'a', sessionId: session.id },
    });
  });

  it('refuses cooling_off in the CTE without consuming the code and audits the refusal', async () => {
    const accountId = await insertAccount(owner);
    const session = await seedSession(accountId);
    await seedRecentMethod(accountId);
    const code = await seedCode(accountId, 'current');

    const opened = await openGate(session.tokenHash, {
      action: 'method_remove',
      emailHash: code.emailHash,
      codeHash: code.codeHash,
      newEmailHash: null,
      newCodeHash: null,
    });
    expect(opened).toEqual({ outcome: 'cooling_off' });

    const codes = await owner.query<{
      attempts: number;
      status: string;
      consumed: boolean;
    }>(
      `SELECT attempts, status, consumed_at IS NOT NULL AS consumed
       FROM uts.email_codes WHERE id = $1`,
      [code.id]
    );
    expect(codes.rows).toEqual([{ attempts: 0, status: 'pending', consumed: false }]);

    const passes = await owner.query(
      'SELECT 1 FROM uts.gate_passes WHERE browser_session_id = $1',
      [session.id]
    );
    expect(passes.rows).toEqual([]);

    const audits = await auditRows(accountId);
    expect(audits.map(row => row.type)).toEqual(['ai.kilo.uts.gate.refused']);
    expect(audits[0].event.data).toMatchObject({
      outcome: 'denied',
      outcomeDetail: 'method added in the last 24 hours',
      attributes: { action: 'method_remove', tier: 'a', sessionId: session.id },
    });
  });

  it('refuses code_invalid, increments wrong-code attempts, and exhausts at five', async () => {
    for (const [attempts, expected] of [
      [0, { attempts: 1, status: 'pending', consumed: false }],
      [4, { attempts: 5, status: 'exhausted', consumed: false }],
    ] as const) {
      const accountId = await insertAccount(owner);
      const session = await seedSession(accountId);
      const code = await seedCode(accountId, 'current', { attempts });

      const opened = await openGate(session.tokenHash, {
        action: 'passkey_add',
        emailHash: code.emailHash,
        codeHash: randomBytes(32),
        newEmailHash: null,
        newCodeHash: null,
      });
      expect(opened).toEqual({ outcome: 'code_invalid' });

      const codes = await owner.query<{
        attempts: number;
        status: string;
        consumed: boolean;
      }>(
        `SELECT attempts, status, consumed_at IS NOT NULL AS consumed
         FROM uts.email_codes WHERE id = $1`,
        [code.id]
      );
      expect(codes.rows).toEqual([expected]);

      const passes = await owner.query(
        'SELECT 1 FROM uts.gate_passes WHERE browser_session_id = $1',
        [session.id]
      );
      expect(passes.rows).toEqual([]);

      const audits = await auditRows(accountId);
      expect(audits.map(row => row.type)).toEqual(['ai.kilo.uts.gate.refused']);
      expect(audits[0].event.data).toMatchObject({
        outcome: 'denied',
        outcomeDetail: 'email code invalid',
        attributes: { action: 'passkey_add', tier: 'a', sessionId: session.id },
      });
    }
  });

  it('increments only the wrong new code for email_change and leaves current pending', async () => {
    const accountId = await insertAccount(owner);
    const session = await seedSession(accountId);
    const current = await seedCode(accountId, 'current');
    const next = await seedCode(accountId, 'new');

    const opened = await openGate(session.tokenHash, {
      action: 'email_change',
      emailHash: current.emailHash,
      codeHash: current.codeHash,
      newEmailHash: next.emailHash,
      newCodeHash: randomBytes(32),
    });
    expect(opened).toEqual({ outcome: 'code_invalid' });

    const codes = await owner.query<{
      id: string;
      attempts: number;
      status: string;
      consumed: boolean;
    }>(
      `SELECT id, attempts, status, consumed_at IS NOT NULL AS consumed
       FROM uts.email_codes WHERE account_id = $1 ORDER BY address`,
      [accountId]
    );
    expect(codes.rows).toEqual([
      { id: current.id, attempts: 0, status: 'pending', consumed: false },
      { id: next.id, attempts: 1, status: 'pending', consumed: false },
    ]);

    const passes = await owner.query(
      'SELECT 1 FROM uts.gate_passes WHERE browser_session_id = $1',
      [session.id]
    );
    expect(passes.rows).toEqual([]);
  });
});
