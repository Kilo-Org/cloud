import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { openBrowserTierAGatePass } from '../../src/signin/gates-store';

const dialect = new PgDialect();

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const GATE_PASS_ID = '33333333-3333-4333-8333-333333333333';
const TOKEN_HASH = new Uint8Array(32).fill(1);
const EMAIL_HASH = new Uint8Array(32).fill(2);
const CODE_HASH = new Uint8Array(32).fill(3);
const NEW_EMAIL_HASH = new Uint8Array(32).fill(4);
const NEW_CODE_HASH = new Uint8Array(32).fill(5);

type ExecuteStatement = { text: string; params: unknown[] };

type FakeOptions = {
  session?: Record<string, unknown> | null;
  onExecute?: (statement: ExecuteStatement) => unknown[];
};

function sessionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: SESSION_ID,
    accountId: ACCOUNT_ID,
    authTime: '2026-01-01T00:00:00.000Z',
    amr: ['passkey'],
    email: 'operator@example.com',
    importedAt: null,
    ssoConnectionId: null,
    ssoOrganizationId: null,
    selectedSsoActivation: null,
    recent: true,
    refresh: false,
    hasHandle: true,
    ...overrides,
  };
}

function fakeTx(options: FakeOptions = {}) {
  const executes: ExecuteStatement[] = [];
  let selects = 0;
  const updates: string[] = [];

  const select = () => {
    const builder = {
      from() {
        return builder;
      },
      innerJoin() {
        return builder;
      },
      leftJoin() {
        return builder;
      },
      where() {
        return builder;
      },
      orderBy() {
        return builder;
      },
      limit() {
        return builder;
      },
      for() {
        return builder;
      },
      then<TResult1 = unknown[], TResult2 = never>(
        onFulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ) {
        selects++;
        const rows = options.session === null ? [] : [options.session ?? sessionRow()];
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  const update = () => {
    const builder = {
      set() {
        return builder;
      },
      where() {
        return builder;
      },
      returning() {
        updates.push('update');
        return Promise.resolve([{ id: SESSION_ID }]);
      },
      then<TResult1 = unknown[], TResult2 = never>(
        onFulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ) {
        updates.push('update');
        return Promise.resolve([{ id: SESSION_ID }]).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  const tx = {
    select,
    update,
    execute(query: unknown) {
      const compiled = dialect.sqlToQuery(query as never);
      const statement = { text: compiled.sql, params: compiled.params as unknown[] };
      executes.push(statement);
      return Promise.resolve({ rows: options.onExecute?.(statement) ?? [] });
    },
  };

  return {
    tx: tx as unknown as UtsDb,
    statements: {
      get selects() {
        return selects;
      },
      updates,
      executes,
    },
  };
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    environment: 'development' as const,
    sessionTokenHash: TOKEN_HASH,
    action: 'passkey_add' as const,
    emailHash: EMAIL_HASH,
    codeHash: CODE_HASH,
    newEmailHash: null,
    newCodeHash: null,
    ...overrides,
  } as Parameters<typeof openBrowserTierAGatePass>[1];
}

const openedRow = {
  outcome: 'opened',
  gate_pass_id: GATE_PASS_ID,
  expires_at: '2026-01-01T00:10:00.000Z',
};

describe('Tier A gate opening query consolidation', () => {
  it('opens with one CTE after liveBrowserSession', async () => {
    const { tx, statements } = fakeTx({ onExecute: () => [openedRow] });

    const result = await openBrowserTierAGatePass(tx, input());

    expect(result).toEqual({
      outcome: 'opened',
      gatePassId: GATE_PASS_ID,
      expiresAt: new Date(openedRow.expires_at),
    });
    expect(statements.selects).toBe(1);
    expect(statements.executes).toHaveLength(1);
    expect(statements.updates).toEqual([]);

    const sql = statements.executes[0].text;
    expect(sql.trimStart()).toMatch(/^with gate_checks as/i);
    expect(sql).toMatch(/current_code as/i);
    expect(sql).toMatch(/new_code as/i);
    const currentCodeStart = sql.search(/\bcurrent_code as \(/i);
    const newCodeStart = sql.search(/\bnew_code as \(/i);
    const codeStateStart = sql.search(/\bcode_state as \(/i);
    expect(currentCodeStart).toBeGreaterThan(-1);
    expect(newCodeStart).toBeGreaterThan(currentCodeStart);
    expect(codeStateStart).toBeGreaterThan(newCodeStart);
    expect(sql.slice(currentCodeStart, newCodeStart)).toMatch(
      /\(select status from gate_decision\) = 'ok'/i
    );
    expect(sql.slice(newCodeStart, codeStateStart)).toMatch(
      /\(select status from gate_decision\) = 'ok'/i
    );
    expect(sql.match(/\(select status from gate_decision\) = 'ok'/gi)).toHaveLength(2);
    expect(sql).toMatch(/target_codes as/i);
    expect(sql).toMatch(/updated_codes as/i);
    expect(sql).toMatch(/inserted_pass as/i);
    expect(sql).toMatch(/inserted_audit as/i);
    expect(sql).toMatch(/where e\.id = t\.id/i);
    expect(sql).toMatch(/\(e\.attempts \+ 1\)::smallint/i);
    expect(sql).toMatch(/'exhausted'::uts\.email_code_status/i);
    expect(sql).toMatch(/'consumed'::uts\.email_code_status/i);
    expect(sql).toMatch(
      /jsonb_set\([\s\S]*'\{data,attributes,gatePassId\}',\s*to_jsonb\(inserted_pass\.id\)/i
    );
    expect(sql).toMatch(/select count\(\*\) from updated_codes u where u\.matched/i);
    expect(sql).toMatch(/when e\.attempts \+ 1 >= 5/i);
    expect(sql).toMatch(/and not \(c\.code_hash is not null and c\.code_hash =/i);
    expect(sql).toMatch(/insert into "uts"\."audit_events"/i);
    expect(sql).toMatch(/insert into "uts"\."gate_passes"/i);
    expect(sql).not.toMatch(/insert into "uts"\."gate_passes" \("id"/i);
    expect(statements.executes[0].params).toContainEqual(['recent_sign_in', 'email_code']);
  });

  it('locks current and new codes for email_change', async () => {
    const { tx, statements } = fakeTx({ onExecute: () => [openedRow] });

    await expect(
      openBrowserTierAGatePass(
        tx,
        input({
          action: 'email_change',
          newEmailHash: NEW_EMAIL_HASH,
          newCodeHash: NEW_CODE_HASH,
        })
      )
    ).resolves.toMatchObject({ outcome: 'opened' });
    expect(statements.executes).toHaveLength(1);
    const { text, params } = statements.executes[0];
    expect(text.match(/for update/gi)).toHaveLength(2);
    expect(text).toMatch(/c\.address = 'current'/i);
    expect(text).toMatch(/c\.address = 'new'/i);
    expect(text).toMatch(/c\.email_hash = \$\d+/i);
    expect(params).toContainEqual(['recent_sign_in', 'email_code', 'email_code_new']);
    expect(
      params.some(value => Buffer.isBuffer(value) && value.equals(Buffer.from(NEW_EMAIL_HASH)))
    ).toBe(true);
    expect(
      params.some(value => Buffer.isBuffer(value) && value.equals(Buffer.from(NEW_CODE_HASH)))
    ).toBe(true);
  });

  it('sets email_proof_id only for passkey_add and method_add in the insert position', async () => {
    const cases = [
      { action: 'passkey_add', overrides: {}, expected: true },
      { action: 'method_add', overrides: {}, expected: true },
      { action: 'method_remove', overrides: {}, expected: false },
      {
        action: 'email_change',
        overrides: { newEmailHash: NEW_EMAIL_HASH, newCodeHash: NEW_CODE_HASH },
        expected: false,
      },
    ] as const;
    for (const { action, overrides, expected } of cases) {
      const { tx, statements } = fakeTx({ onExecute: () => [openedRow] });
      await openBrowserTierAGatePass(tx, input({ action, ...overrides }));
      const { text, params } = statements.executes[0];
      const insert = text.match(
        /insert into "uts"\."gate_passes"\s*\(([^)]+)\)\s*select\s+([\s\S]*?)\s+from code_decision\b/i
      );
      expect(insert).not.toBeNull();
      const columns = insert?.[1]?.split(',').map(column => column.trim().replace(/^"|"$/g, ''));
      expect(columns).toEqual([
        'account_id',
        'browser_session_id',
        'tier',
        'action',
        'satisfied_by',
        'expires_at',
        'email_proof_id',
      ]);
      const expressions = insert?.[2]?.split(',').map(expression => expression.trim()) ?? [];
      expect(expressions).toHaveLength(columns?.length ?? 0);
      const emailProofExpression = expressions[columns?.indexOf('email_proof_id') ?? -1];
      const match = emailProofExpression?.match(
        /^case when \$(\d+)::boolean\s+then \(select u\.id from updated_codes u where u\.matched limit 1\)\s+else null\s+end$/i
      );
      expect(match).not.toBeNull();
      const emailProof = params[Number(match?.[1]) - 1];
      expect(emailProof).toBe(expected);
    }
  });

  it('short-circuits stale sessions before gate queries', async () => {
    const { tx, statements } = fakeTx({
      session: sessionRow({ recent: false }),
      onExecute: () => [],
    });

    await expect(openBrowserTierAGatePass(tx, input())).resolves.toEqual({
      outcome: 'gate_required',
    });
    expect(statements.selects).toBe(1);
    expect(statements.updates).toHaveLength(1);
    expect(statements.executes).toHaveLength(1);
    const audit = statements.executes[0];
    expect(audit.text).toMatch(/insert into "uts"\."audit_events"/i);
    expect(audit.text).not.toMatch(/gate_checks|email_codes/i);
    expect(audit.params).toContain('ai.kilo.uts.gate.refused');
    const event = audit.params.find(
      value => typeof value === 'string' && value.startsWith('{') && value.includes('gate.refused')
    );
    expect(typeof event).toBe('string');
    expect(JSON.parse(event as string)).toMatchObject({
      type: 'ai.kilo.uts.gate.refused',
      data: {
        outcome: 'denied',
        outcomeDetail: 'strongest-method sign-in required',
      },
    });
  });

  it.each([
    ['gate_required', 'strongest-method sign-in required'],
    ['cooling_off', 'method added in the last 24 hours'],
    ['code_invalid', 'email code invalid'],
  ] as const)('runs one gated CTE and refusal audit for %s', async (outcome, reason) => {
    const { tx, statements } = fakeTx({
      onExecute: statement => {
        if (statement.text.includes('gate_checks')) {
          return [{ outcome, gate_pass_id: null, expires_at: null }];
        }
        return [];
      },
    });

    await expect(openBrowserTierAGatePass(tx, input())).resolves.toEqual({ outcome });
    expect(statements.selects).toBe(1);
    expect(statements.executes).toHaveLength(2);
    const gate = statements.executes.find(statement => statement.text.includes('gate_checks'));
    expect(gate).toBeDefined();
    expect(gate?.text).toMatch(/\(select status from gate_decision\) = 'ok'/i);
    expect(statements.updates).toHaveLength(1);
    const audit = statements.executes.find(statement => !statement.text.includes('gate_checks'));
    expect(audit).toBeDefined();
    expect(audit?.text).toMatch(/insert into "uts"\."audit_events"/i);
    const event = audit?.params.find(
      value => typeof value === 'string' && value.startsWith('{') && value.includes('gate.refused')
    );
    expect(typeof event).toBe('string');
    expect(JSON.parse(event as string)).toMatchObject({
      type: 'ai.kilo.uts.gate.refused',
      data: { outcomeDetail: reason },
    });
  });

  it('returns no_session without querying gates or auditing', async () => {
    const { tx, statements } = fakeTx({ session: null });

    await expect(openBrowserTierAGatePass(tx, input())).resolves.toEqual({
      outcome: 'no_session',
    });
    expect(statements.selects).toBe(1);
    expect(statements.updates).toEqual([]);
    expect(statements.executes).toEqual([]);
  });

  it('validates inputs before any database query', async () => {
    const { tx, statements } = fakeTx();
    await expect(
      openBrowserTierAGatePass(tx, input({ action: 'bogus' as never }))
    ).rejects.toMatchObject({ sqlState: '22023' });
    await expect(openBrowserTierAGatePass(tx, input({ codeHash: null }))).rejects.toMatchObject({
      sqlState: '22004',
    });
    expect(statements.selects).toBe(0);
    expect(statements.executes).toEqual([]);
  });
});
