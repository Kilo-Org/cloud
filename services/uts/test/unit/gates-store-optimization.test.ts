import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { openBrowserTierAGatePass } from '../../src/signin/gates-store';

const dialect = new PgDialect();

const testUuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const ACCOUNT_ID = testUuid(1);
const SESSION_ID = testUuid(2);
const GATE_PASS_ID = testUuid(3);
const CODE_ID = testUuid(4);
const EXPIRY = '2026-12-22T12:00:00.000Z';
const EMAIL_HASH = Buffer.alloc(32, 1);
const CODE_HASH = Buffer.alloc(32, 2);
const NEW_EMAIL_HASH = Buffer.alloc(32, 3);
const NEW_CODE_HASH = Buffer.alloc(32, 4);
const SESSION_TOKEN_HASH = Buffer.alloc(32, 5);

type SelectStatement = {
  kind: 'select';
  tables: string[];
  joins: { kind: 'inner' | 'left'; table: string }[];
  keys: string[];
  lock?: string;
};
type UpdateStatement = {
  kind: 'update';
  table: string;
  setKeys: string[];
  returning?: string[];
};
type ExecuteStatement = { kind: 'execute'; text: string; params: unknown[] };
type Statement = SelectStatement | UpdateStatement | ExecuteStatement;

type FakeOptions = {
  session?: Record<string, unknown> | null;
  code?: Record<string, unknown> | null;
  cteResult?: Record<string, unknown>;
};

const defaultSession = {
  id: SESSION_ID,
  accountId: ACCOUNT_ID,
  amr: ['passkey'],
  recent: true,
  ssoConnectionId: null,
};
const defaultCode = { id: CODE_ID, hash: CODE_HASH, attempts: 0 };
const openedRow = { outcome: 'opened', gate_pass_id: GATE_PASS_ID, expires_at: EXPIRY };

function tableName(table: unknown): string {
  try {
    return String(getTableName(table as never));
  } catch {
    return 'other';
  }
}

function fakeTx(options: FakeOptions = {}) {
  const statements: Statement[] = [];

  function selectBuilder(selection: Record<string, unknown>) {
    const statement: SelectStatement = {
      kind: 'select',
      tables: [],
      joins: [],
      keys: Object.keys(selection),
    };
    let resolved: Promise<unknown[]> | undefined;
    const finish = () => {
      if (resolved) return resolved;
      statements.push(statement);
      const rows =
        statement.tables.includes('browser_sessions') && statement.tables.includes('accounts')
          ? options.session === undefined
            ? [defaultSession]
            : options.session === null
              ? []
              : [options.session]
          : statement.tables.includes('email_codes')
            ? options.code === undefined
              ? [defaultCode]
              : options.code === null
                ? []
                : [options.code]
            : [];
      resolved = Promise.resolve(rows);
      return resolved;
    };
    const builder = {
      from(table: unknown) {
        statement.tables.push(tableName(table));
        return builder;
      },
      innerJoin(table: unknown) {
        const name = tableName(table);
        statement.tables.push(name);
        statement.joins.push({ kind: 'inner', table: name });
        return builder;
      },
      leftJoin(table: unknown) {
        const name = tableName(table);
        statement.tables.push(name);
        statement.joins.push({ kind: 'left', table: name });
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
      for(mode: string) {
        statement.lock = mode;
        return builder;
      },
      then<TResult1 = unknown[], TResult2 = never>(
        onFulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ) {
        return finish().then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  function updateBuilder(table: unknown) {
    const statement: UpdateStatement = {
      kind: 'update',
      table: tableName(table),
      setKeys: [],
    };
    const finish = () => {
      statements.push(statement);
      return Promise.resolve([]);
    };
    const builder = {
      set(values: Record<string, unknown>) {
        statement.setKeys = Object.keys(values);
        return builder;
      },
      where() {
        return builder;
      },
      returning(selection: Record<string, unknown>) {
        statement.returning = Object.keys(selection);
        return finish();
      },
      then<TResult1 = unknown[], TResult2 = never>(
        onFulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ) {
        return finish().then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  const tx = {
    select(selection: Record<string, unknown> = {}) {
      return selectBuilder(selection);
    },
    update(table: unknown) {
      return updateBuilder(table);
    },
    execute(query: SQL) {
      const compiled = dialect.sqlToQuery(query);
      const statement: ExecuteStatement = {
        kind: 'execute',
        text: compiled.sql,
        params: compiled.params,
      };
      statements.push(statement);
      const text = statement.text;
      const rows = /with\s+precheck\s+as/i.test(text)
        ? [options.cteResult ?? openedRow]
        : /has_passkey/i.test(text)
          ? [{ has_passkey: false, has_sso: false, method_added: false }]
          : /insert\s+into[\s\S]*gate_passes/i.test(text)
            ? [{ id: GATE_PASS_ID, expires_at: EXPIRY }]
            : [];
      return Promise.resolve({ rows, fields: [], rowCount: rows.length, command: 'SELECT' });
    },
  };

  return { tx: tx as unknown as UtsDb, statements };
}

type GateInput = Parameters<typeof openBrowserTierAGatePass>[1];

function gateInput(overrides: Partial<GateInput> = {}): GateInput {
  return {
    environment: 'production',
    action: 'passkey_add',
    emailHash: EMAIL_HASH,
    codeHash: CODE_HASH,
    newEmailHash: null,
    newCodeHash: null,
    sessionTokenHash: SESSION_TOKEN_HASH,
    ...overrides,
  };
}

const selects = (statements: readonly Statement[]) =>
  statements.filter((statement): statement is SelectStatement => statement.kind === 'select');
const updates = (statements: readonly Statement[]) =>
  statements.filter((statement): statement is UpdateStatement => statement.kind === 'update');
const executes = (statements: readonly Statement[]) =>
  statements.filter((statement): statement is ExecuteStatement => statement.kind === 'execute');

function cte(sql: string, start: string, end: string): string {
  const startIndex = sql.indexOf(start);
  const endIndex = sql.indexOf(end, startIndex + start.length);
  expect(startIndex).toBeGreaterThanOrEqual(0);
  expect(endIndex).toBeGreaterThan(startIndex);
  return sql.slice(startIndex, endIndex);
}

function auditEnvelope(params: readonly unknown[]) {
  const text = params.find(
    (value): value is string => typeof value === 'string' && value.startsWith('{"specversion"')
  );
  expect(text).toBeDefined();
  return JSON.parse(text as string) as {
    type: string;
    data: {
      classUid: number;
      activityId: number;
      outcome: string;
      actor: { kind: string; id: string };
      attributes: Record<string, unknown>;
    };
  };
}

describe('Tier A gate opening statement consolidation', () => {
  it('opens a single-code Tier A gate with two round trips and one combined CTE', async () => {
    const { tx, statements } = fakeTx();

    const result = await openBrowserTierAGatePass(tx, gateInput());

    expect(result).toEqual({
      outcome: 'opened',
      gatePassId: GATE_PASS_ID,
      expiresAt: new Date(EXPIRY),
    });
    expect(statements).toHaveLength(2);
    expect(selects(statements)).toHaveLength(1);
    expect(updates(statements)).toEqual([]);
    const [query] = executes(statements);
    const sql = query.text;

    expect(sql).toMatch(/^\s*with precheck as/i);
    expect(sql).toMatch(/current_candidate as materialized/i);
    expect(sql).toMatch(/new_candidate as materialized/i);
    expect(sql).toMatch(/exists \(select 1 from allowed\)/i);
    expect(sql).toMatch(/increments as \(/i);
    expect(sql).toMatch(/attempts\s*=\s*attempts \+ 1/i);
    expect(sql).toMatch(/attempts \+ 1 >= 5/i);
    expect(sql).toMatch(/is distinct from candidates\.expected_hash/i);
    expect(sql).toMatch(/consumed as \(/i);
    expect(sql).toMatch(/set status = 'consumed', consumed_at = now\(\)/i);
    expect(sql).toMatch(/jsonb_set\(/i);
    expect(sql).toMatch(/\{data,attributes,gatePassId\}/);
    expect(sql).toMatch(/to_jsonb\(inserted_pass\.id\)/i);
    expect(sql).toMatch(/insert\s+into[\s\S]*gate_passes/i);
    expect(sql).toMatch(/insert\s+into[\s\S]*audit_events/i);
    expect(sql).toMatch(/when not precheck\.strongest_ok then 'gate_required'/i);
    expect(sql).toMatch(/when precheck\.cooling_off then 'cooling_off'/i);
    expect(sql).toMatch(/when not decision_state\.codes_ok then 'code_invalid'/i);
    // A passkey amr still probes current account state: a removed passkey makes SSO the strongest
    // method, so a session without sso amr must be refused.
    expect(sql).toMatch(/passkey_credentials/i);
    expect(sql).toMatch(/sign_in_methods/i);

    const passSql = cte(sql, 'inserted_pass as (', 'inserted_audit as (');
    expect(passSql).toMatch(/where decision_state\.codes_ok/i);
    expect(passSql).toMatch(/decision_state\.current_id/i);
    const auditSql = cte(sql, 'inserted_audit as (', 'returning 1');
    expect(auditSql).toMatch(/from inserted_pass/i);

    expect(query.params).toContainEqual(['recent_sign_in', 'email_code']);
    const envelope = auditEnvelope(query.params);
    expect(envelope).toMatchObject({
      type: 'ai.kilo.uts.gate.passed',
      data: {
        classUid: 3001,
        activityId: 99,
        outcome: 'success',
        actor: { kind: 'user', id: ACCOUNT_ID },
        attributes: {
          action: 'passkey_add',
          tier: 'a',
          gateChecks: ['recent_sign_in', 'email_code'],
          sessionId: SESSION_ID,
        },
      },
    });
    expect(envelope.data.attributes).not.toHaveProperty('gatePassId');
  });

  it('locks email_change current then new codes in one statement and leaves the pass proof unset', async () => {
    const { tx, statements } = fakeTx();

    const result = await openBrowserTierAGatePass(
      tx,
      gateInput({
        action: 'email_change',
        newEmailHash: NEW_EMAIL_HASH,
        newCodeHash: NEW_CODE_HASH,
      })
    );

    expect(result).toEqual({
      outcome: 'opened',
      gatePassId: GATE_PASS_ID,
      expiresAt: new Date(EXPIRY),
    });
    expect(statements).toHaveLength(2);
    expect(updates(statements)).toEqual([]);
    const [query] = executes(statements);
    const sql = query.text;

    const currentSql = cte(
      sql,
      'current_candidate as materialized',
      'new_candidate as materialized'
    );
    const newSql = cte(sql, 'new_candidate as materialized', 'candidates as (');
    expect(currentSql).toMatch(/address = 'current'/i);
    expect(currentSql).toMatch(/for update/i);
    expect(newSql).toMatch(/address = 'new'/i);
    expect(newSql).toMatch(/for update/i);
    expect(newSql).toMatch(/current_candidate/i);

    const decisionSql = cte(sql, 'decision_state as (', 'consumed as (');
    expect(decisionSql).toMatch(/current_id is not null\s+and new_id is not null/i);

    const incrementsSql = cte(sql, 'increments as (', 'decision as (');
    expect(incrementsSql).toMatch(/attempts = attempts \+ 1/i);
    expect(incrementsSql).toMatch(/case when attempts \+ 1 >= 5 then 'exhausted'/i);
    expect(incrementsSql).toMatch(
      /candidates\.code_hash is distinct from candidates\.expected_hash/i
    );

    const consumedSql = cte(sql, 'consumed as (', 'inserted_pass as (');
    expect(consumedSql).toMatch(/decision_state\.codes_ok/i);
    expect(consumedSql).toMatch(/status = 'consumed', consumed_at = now\(\)/i);

    const passSql = cte(sql, 'inserted_pass as (', 'inserted_audit as (');
    expect(passSql).toMatch(/null::uuid/i);
    expect(passSql).not.toMatch(/decision_state\.current_id/i);

    expect(query.params).toContainEqual(['recent_sign_in', 'email_code', 'email_code_new']);
    expect(auditEnvelope(query.params).data.attributes).toMatchObject({
      action: 'email_change',
      gateChecks: ['recent_sign_in', 'email_code', 'email_code_new'],
      sessionId: SESSION_ID,
    });
  });

  it.each(['gate_required', 'cooling_off', 'code_invalid'] as const)(
    'returns %s from the combined CTE without issuing separate email-code writes',
    async outcome => {
      const { tx, statements } = fakeTx({
        cteResult: { outcome, gate_pass_id: null, expires_at: null },
      });

      await expect(openBrowserTierAGatePass(tx, gateInput())).resolves.toEqual({ outcome });

      expect(executes(statements)).toHaveLength(1);
      expect(updates(statements).filter(statement => statement.table === 'email_codes')).toEqual(
        []
      );
      expect(executes(statements)[0]?.text).toMatch(/exists \(select 1 from allowed\)/i);
    }
  );

  it('short-circuits a non-recent session before running the precheck and code-locking CTE', async () => {
    const { tx, statements } = fakeTx({ session: { ...defaultSession, recent: false } });

    await expect(openBrowserTierAGatePass(tx, gateInput())).resolves.toEqual({
      outcome: 'gate_required',
    });

    expect(selects(statements)).toHaveLength(1);
    expect(executes(statements)).toEqual([]);
    expect(updates(statements).map(statement => statement.table)).toEqual(['browser_sessions']);
  });

  it('probes strongest methods against current account state for the session amr', async () => {
    const passkey = fakeTx({ session: { ...defaultSession, amr: ['passkey'] } });
    await openBrowserTierAGatePass(passkey.tx, gateInput());
    const passkeySql = executes(passkey.statements)[0]?.text ?? '';
    expect(passkeySql).toMatch(
      /exists \(\s*select 1 from[\s\S]*passkey_credentials[\s\S]*?\)\s*or not exists \(\s*select 1 from[\s\S]*sign_in_methods/i
    );

    const both = fakeTx({ session: { ...defaultSession, amr: ['passkey', 'sso'] } });
    await openBrowserTierAGatePass(both.tx, gateInput());
    const bothSql = executes(both.statements)[0]?.text ?? '';
    expect(bothSql).not.toMatch(/passkey_credentials/i);
    expect(bothSql).not.toMatch(/sign_in_methods/i);

    const sso = fakeTx({ session: { ...defaultSession, amr: ['sso'] } });
    await openBrowserTierAGatePass(sso.tx, gateInput());
    const ssoSql = executes(sso.statements)[0]?.text ?? '';
    expect(ssoSql).toMatch(/not exists \(\s*select 1 from[\s\S]*passkey_credentials/i);
    expect(ssoSql).not.toMatch(/sign_in_methods/i);

    const other = fakeTx({ session: { ...defaultSession, amr: ['email_code'] } });
    await openBrowserTierAGatePass(other.tx, gateInput());
    const otherSql = executes(other.statements)[0]?.text ?? '';
    expect(otherSql).toMatch(/passkey_credentials/i);
    expect(otherSql).toMatch(/sign_in_methods/i);
  });

  it.each([
    ['missing email hash', gateInput({ emailHash: null }), '22004'],
    ['missing code hash', gateInput({ codeHash: null }), '22004'],
    ['unsupported action', gateInput({ action: 'pat_create' }), '22023'],
    ['email_change without new codes', gateInput({ action: 'email_change' }), '22023'],
    [
      'email_change to the same address',
      gateInput({
        action: 'email_change',
        newEmailHash: EMAIL_HASH,
        newCodeHash: NEW_CODE_HASH,
      }),
      '22023',
    ],
  ] as const)(
    'rejects %s with SQLSTATE %s before any statement runs',
    async (_name, input, sqlState) => {
      const { tx, statements } = fakeTx();

      await expect(openBrowserTierAGatePass(tx, input)).rejects.toMatchObject({
        failure: 'permanent',
        sqlState,
      });
      expect(statements).toEqual([]);
    }
  );
});
