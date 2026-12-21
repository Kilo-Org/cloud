import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { useTierACode, useTierACodes } from '../../src/signin/email/store';
import { openBrowserTierAGatePass } from '../../src/signin/gates-store';

const dialect = new PgDialect();

const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_ID = 'oauth/account-1';
const PASS_ID = '33333333-3333-4333-8333-333333333333';
const CURRENT_CODE_ID = '44444444-4444-4444-8444-444444444444';
const NEW_CODE_ID = '55555555-5555-4555-8555-555555555555';
const EXPIRES_AT = '2026-12-21T00:10:00.000Z';
const CURRENT_HASH = new Uint8Array(32).fill(1);
const CURRENT_CODE_HASH = new Uint8Array(32).fill(2);
const NEW_HASH = new Uint8Array(32).fill(3);
const NEW_CODE_HASH = new Uint8Array(32).fill(4);
const SESSION_TOKEN_HASH = new Uint8Array(32).fill(5);

type Call = { sql: string; params: unknown[] };
type Row = Record<string, unknown>;

function compile(query: unknown): Call {
  const result = dialect.sqlToQuery(query as Parameters<typeof dialect.sqlToQuery>[0]);
  return { sql: result.sql.replace(/\s+/g, ' ').toLowerCase(), params: [...result.params] };
}

const sessionRow = {
  id: SESSION_ID,
  accountId: ACCOUNT_ID,
  authTime: new Date('2026-12-21T00:00:00.000Z'),
  amr: ['passkey'],
  email: null,
  importedAt: null,
  ssoConnectionId: null,
  ssoOrganizationId: null,
  selectedSsoActivation: null,
  recent: true,
  refresh: false,
  hasHandle: false,
};

function fakeTx(
  options: {
    session?: Row | null;
    execute?: (call: Call, index: number) => Row[];
  } = {}
) {
  const executed: Call[] = [];
  const selects: Row[] = [];
  const updates: Call[] = [];
  const session = options.session === undefined ? sessionRow : options.session;
  const selectBuilder = {
    _fields: undefined as Row | undefined,
    from() {
      return selectBuilder;
    },
    innerJoin() {
      return selectBuilder;
    },
    where() {
      return selectBuilder;
    },
    then(onFulfilled?: (value: Row[]) => unknown, onRejected?: (reason: unknown) => unknown) {
      return Promise.resolve(session === null ? [] : [session]).then(onFulfilled, onRejected);
    },
  };
  const updateBuilder = {
    set(fields: Row) {
      updates.push({ sql: 'update', params: [fields] });
      return updateBuilder;
    },
    where() {
      return updateBuilder;
    },
    returning() {
      return Promise.resolve([{ id: SESSION_ID }]);
    },
    then(onFulfilled?: (value: Row[]) => unknown, onRejected?: (reason: unknown) => unknown) {
      return Promise.resolve([]).then(onFulfilled, onRejected);
    },
  };
  const tx = {
    select(fields?: Row) {
      selects.push(fields ?? {});
      return selectBuilder;
    },
    update() {
      return updateBuilder;
    },
    execute(query: unknown) {
      const call = compile(query);
      const index = executed.length;
      executed.push(call);
      return Promise.resolve({ rows: options.execute?.(call, index) ?? [] });
    },
  } as unknown as UtsDb;
  return { tx, executed, selects, updates };
}

type GateInput = Parameters<typeof openBrowserTierAGatePass>[1];

function gateInput(overrides: Partial<GateInput> = {}): GateInput {
  return {
    environment: 'production',
    action: 'passkey_add',
    emailHash: CURRENT_HASH,
    codeHash: CURRENT_CODE_HASH,
    newEmailHash: null,
    newCodeHash: null,
    sessionTokenHash: SESSION_TOKEN_HASH,
    ...overrides,
  };
}

function successHandler(call: Call): Row[] {
  if (call.sql.includes('has_passkey')) {
    return [{ has_passkey: true, has_sso: false, method_added: false }];
  }
  if (call.sql.includes('cross join lateral')) {
    return call.params.includes('new')
      ? [
          { source_index: 0, id: CURRENT_CODE_ID },
          { source_index: 1, id: NEW_CODE_ID },
        ]
      : [{ source_index: 0, id: CURRENT_CODE_ID }];
  }
  if (call.sql.includes('inserted_pass')) return [{ id: PASS_ID, expires_at: EXPIRES_AT }];
  return [];
}

describe('Tier A gate SQL round trips', () => {
  it('denies a stale session without the precheck query or email_codes table', async () => {
    const { tx, executed, updates } = fakeTx({
      session: { ...sessionRow, recent: false },
    });

    const result = await openBrowserTierAGatePass(tx, gateInput());

    expect(result).toEqual({ outcome: 'gate_required' });
    expect(updates).toHaveLength(1);
    expect(executed).toHaveLength(1);
    expect(executed[0]?.sql).toContain('audit_events');
    expect(executed[0]?.params[1]).toBe('ai.kilo.uts.gate.refused');
    expect(executed.some(call => call.sql.includes('has_passkey'))).toBe(false);
    expect(executed.some(call => call.sql.includes('email_codes'))).toBe(false);
  });

  it('opens a passkey_add pass in one lookup statement and one write CTE', async () => {
    const { tx, executed, updates } = fakeTx({
      execute: successHandler,
    });

    const result = await openBrowserTierAGatePass(tx, gateInput());

    expect(result).toEqual({
      outcome: 'opened',
      gatePassId: PASS_ID,
      expiresAt: new Date(EXPIRES_AT),
    });
    expect(updates).toHaveLength(0);
    expect(executed).toHaveLength(3);

    const lookup = executed[1]!;
    expect(lookup.sql).toContain('cross join lateral');
    expect(lookup.sql).toContain('order by "uts"."email_codes"."created_at" desc');
    expect(lookup.sql).toContain('limit 1 for update');
    expect(lookup.sql).toContain('is not distinct from');
    expect(lookup.sql).toContain('update "uts"."email_codes"');
    expect(lookup.sql.match(/update "uts"\."email_codes"/g) ?? []).toHaveLength(1);

    const write = executed[2]!;
    expect(write.sql).toContain('with consumed as (');
    expect(write.sql).toContain('inserted_pass as (');
    expect(write.sql).toContain('inserted_audit as (');
    expect(write.sql).toContain('update "uts"."email_codes"');
    expect(write.sql).toContain('insert into "uts"."gate_passes"');
    expect(write.sql).toContain('insert into "uts"."audit_events"');
    expect(write.sql).toContain('jsonb_set');
    expect(write.sql).toContain('{data,attributes,gatepassid}');
    expect(write.sql.match(/insert into/g) ?? []).toHaveLength(2);
    // passkey_add stores the consumed current email code as its proof.
    expect(write.params.filter(value => value === CURRENT_CODE_ID)).toHaveLength(2);
  });

  it('checks both email_change codes in one lookup and records email_code_new', async () => {
    const { tx, executed } = fakeTx({
      execute: successHandler,
    });

    const result = await openBrowserTierAGatePass(
      tx,
      gateInput({
        action: 'email_change',
        newEmailHash: NEW_HASH,
        newCodeHash: NEW_CODE_HASH,
      })
    );

    expect(result.outcome).toBe('opened');
    expect(executed).toHaveLength(3);
    const lookups = executed.filter(call => call.sql.includes('cross join lateral'));
    expect(lookups).toHaveLength(1);
    const lookup = lookups[0]!;
    expect(lookup.sql).toContain('with requested as materialized');
    expect(lookup.params).toContain('current');
    expect(lookup.params).toContain('new');
    expect(lookup.params.filter(value => Buffer.isBuffer(value))).toHaveLength(4);

    const write = executed[2]!;
    expect(write.params.some(value => value === CURRENT_CODE_ID)).toBe(true);
    expect(write.params.some(value => value === NEW_CODE_ID)).toBe(true);
    expect(
      write.params.some(value => Array.isArray(value) && value.includes('email_code_new'))
    ).toBe(true);
    // email_change does not set email_proof_id.
    expect(write.params).toContain(null);
  });

  it('keeps callback outcomes in their existing precedence order', async () => {
    const noSession = fakeTx({ session: null });
    expect(await openBrowserTierAGatePass(noSession.tx, gateInput())).toEqual({
      outcome: 'no_session',
    });
    expect(noSession.executed).toHaveLength(0);
    expect(noSession.updates).toHaveLength(0);

    const coolingOff = fakeTx({
      session: { ...sessionRow, amr: ['email'] },
      execute: call => {
        if (call.sql.includes('has_passkey')) {
          return [{ has_passkey: true, has_sso: false, method_added: true }];
        }
        return [];
      },
    });
    expect(await openBrowserTierAGatePass(coolingOff.tx, gateInput())).toEqual({
      outcome: 'gate_required',
    });
    expect(coolingOff.executed.some(call => call.sql.includes('email_codes'))).toBe(false);

    const cooling = fakeTx({
      execute: call => {
        if (call.sql.includes('has_passkey')) {
          return [{ has_passkey: true, has_sso: false, method_added: true }];
        }
        return [];
      },
    });
    expect(await openBrowserTierAGatePass(cooling.tx, gateInput())).toEqual({
      outcome: 'cooling_off',
    });
    expect(cooling.executed.some(call => call.sql.includes('email_codes'))).toBe(false);
  });

  it('checks both email_change codes even when one fails', async () => {
    const { tx, executed } = fakeTx({
      execute: call => {
        if (call.sql.includes('has_passkey')) {
          return [{ has_passkey: true, has_sso: false, method_added: false }];
        }
        if (call.sql.includes('cross join lateral')) {
          return [
            { source_index: 0, id: null },
            { source_index: 1, id: NEW_CODE_ID },
          ];
        }
        return [];
      },
    });

    const result = await openBrowserTierAGatePass(
      tx,
      gateInput({
        action: 'email_change',
        newEmailHash: NEW_HASH,
        newCodeHash: NEW_CODE_HASH,
      })
    );

    expect(result).toEqual({ outcome: 'code_invalid' });
    expect(executed).toHaveLength(3);
    expect(executed[1]?.sql).toContain('cross join lateral');
    expect(executed[2]?.sql).toContain('audit_events');
    expect(executed[2]?.params[1]).toBe('ai.kilo.uts.gate.refused');
  });

  it('sets email_proof_id only for passkey_add and method_add', async () => {
    for (const [action, proofCount] of [
      ['passkey_add', 2],
      ['method_add', 2],
      ['passkey_remove', 1],
      ['method_remove', 1],
    ] as const) {
      const { tx, executed } = fakeTx({
        execute: successHandler,
      });
      const result = await openBrowserTierAGatePass(tx, gateInput({ action }));
      expect(result.outcome).toBe('opened');
      const write = executed[2]!;
      expect(write.params.filter(value => value === CURRENT_CODE_ID)).toHaveLength(proofCount);
      expect(write.sql).toContain('"email_proof_id"');
    }
  });
});

describe('useTierACodes batching', () => {
  it('returns aligned ids and increments mismatches in one statement', async () => {
    const executed: Call[] = [];
    const tx = {
      execute(query: unknown) {
        executed.push(compile(query));
        return Promise.resolve({
          rows: [
            { source_index: 0, id: null },
            { source_index: 1, id: NEW_CODE_ID },
          ],
        });
      },
    } as unknown as UtsDb;

    const ids = await useTierACodes(tx, ACCOUNT_ID, [
      { address: 'current', emailHash: CURRENT_HASH, codeHash: CURRENT_CODE_HASH },
      { address: 'new', emailHash: NEW_HASH, codeHash: NEW_CODE_HASH },
    ]);

    expect(ids).toEqual([null, NEW_CODE_ID]);
    expect(executed).toHaveLength(1);
    const sql = executed[0]!.sql;
    expect(sql).toContain('cross join lateral');
    expect(sql).toContain('is not distinct from');
    expect(sql).toContain('update "uts"."email_codes"');
    expect(sql.match(/update "uts"\."email_codes"/g) ?? []).toHaveLength(1);
    expect(sql).toContain('not locked.correct');
    expect(sql).toContain('"uts"."email_codes"."attempts" + 1 >= 5');
    expect(sql).toContain("then 'exhausted'::uts.email_code_status");
    expect(executed[0]!.params).toContain('current');
    expect(executed[0]!.params).toContain('new');
  });

  it('keeps the legacy useTierACode wrapper and skips a null email hash', async () => {
    const executed: Call[] = [];
    const tx = {
      execute(query: unknown) {
        executed.push(compile(query));
        return Promise.resolve({ rows: [{ source_index: 0, id: CURRENT_CODE_ID }] });
      },
    } as unknown as UtsDb;

    expect(await useTierACode(tx, ACCOUNT_ID, 'current', CURRENT_HASH, CURRENT_CODE_HASH)).toBe(
      CURRENT_CODE_ID
    );
    expect(executed).toHaveLength(1);
    expect(executed[0]!.sql).toContain('cross join lateral');
    expect(executed[0]!.params).toContain('current');

    expect(await useTierACode(tx, ACCOUNT_ID, 'current', null, CURRENT_CODE_HASH)).toBe(null);
    expect(executed).toHaveLength(1);
  });
});
