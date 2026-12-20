import { getTableName, sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { openBrowserTierAGatePass } from '../../src/signin/gates-store';

const dialect = new PgDialect();

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const GATE_PASS_ID = '55555555-5555-4555-8555-555555555555';
const CURRENT_CODE_ID = '77777777-7777-4777-8777-777777777777';
const NEW_CODE_ID = '88888888-8888-4888-8888-888888888888';
const EMAIL_HASH = Buffer.alloc(32, 1);
const CODE_HASH = Buffer.alloc(32, 2);
const NEW_EMAIL_HASH = Buffer.alloc(32, 3);
const NEW_CODE_HASH = Buffer.alloc(32, 4);
const WRONG_HASH = Buffer.alloc(32, 9);

type SelectStatement = { kind: 'select'; tables: string[]; keys: string[]; where: string };
type UpdateStatement = {
  kind: 'update';
  table: string;
  where: string;
  params: unknown[];
  set: Record<string, string>;
};
type ExecuteStatement = { kind: 'execute'; text: string; params: unknown[] };
type Statement = SelectStatement | UpdateStatement | ExecuteStatement;

type FakeOptions = {
  onSelect?: (statement: SelectStatement) => unknown[];
  onUpdate?: (statement: UpdateStatement) => unknown[];
  onExecute?: (statement: ExecuteStatement) => unknown[];
};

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
      keys: Object.keys(selection),
      where: '',
    };
    const builder = {
      from(table: unknown) {
        statement.tables.push(tableName(table));
        return builder;
      },
      innerJoin(table: unknown) {
        statement.tables.push(tableName(table));
        return builder;
      },
      where(condition: SQL) {
        statement.where = dialect.sqlToQuery(condition).sql;
        return builder;
      },
      limit() {
        return builder;
      },
      orderBy() {
        return builder;
      },
      for() {
        return builder;
      },
      getSQL() {
        return sql`select 1`;
      },
      then<TResult1 = unknown[], TResult2 = never>(
        onFulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ) {
        statements.push(statement);
        return Promise.resolve(options.onSelect?.(statement) ?? []).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  function updateBuilder(table: unknown) {
    const statement: UpdateStatement = {
      kind: 'update',
      table: tableName(table),
      where: '',
      params: [],
      set: {},
    };
    const finish = () => {
      statements.push(statement);
      return Promise.resolve(options.onUpdate?.(statement) ?? []);
    };
    const builder = {
      set(values: Record<string, unknown>) {
        for (const [key, value] of Object.entries(values)) {
          if (value && typeof value === 'object' && 'queryChunks' in value) {
            statement.set[key] = dialect.sqlToQuery(value as SQL).sql;
          }
        }
        return builder;
      },
      where(condition: SQL) {
        const compiled = dialect.sqlToQuery(condition);
        statement.where = compiled.sql;
        statement.params = compiled.params;
        return builder;
      },
      returning() {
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
      return Promise.resolve({ rows: options.onExecute?.(statement) ?? [] });
    },
  };

  return { tx: tx as unknown as UtsDb, statements };
}

const executes = (statements: readonly Statement[]) =>
  statements.filter((statement): statement is ExecuteStatement => statement.kind === 'execute');
const updates = (statements: readonly Statement[]) =>
  statements.filter((statement): statement is UpdateStatement => statement.kind === 'update');

function liveSessionRow() {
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
  };
}

function codeRows(overrides: { currentHash?: Buffer; newHash?: Buffer } = {}) {
  return [
    {
      id: CURRENT_CODE_ID,
      address: 'current',
      code_hash: overrides.currentHash ?? CODE_HASH,
      attempts: 0,
    },
    {
      id: NEW_CODE_ID,
      address: 'new',
      code_hash: overrides.newHash ?? NEW_CODE_HASH,
      attempts: 0,
    },
  ];
}

function gateTx(options: { codeRows?: ReturnType<typeof codeRows> } = {}) {
  return fakeTx({
    onSelect: statement => {
      if (statement.tables.includes('browser_sessions')) return [liveSessionRow()];
      if (statement.tables.includes('email_codes') && statement.keys.includes('hash')) {
        return [{ id: CURRENT_CODE_ID, hash: CODE_HASH, attempts: 0 }];
      }
      return [];
    },
    onUpdate: () => [],
    onExecute: statement => {
      const text = statement.text.toLowerCase();
      if (text.includes('has_passkey')) {
        return [{ has_passkey: true, has_sso: false, method_added: false }];
      }
      if (text.includes('with latest as materialized')) return options.codeRows ?? codeRows();
      if (text.includes('insert into "uts"."gate_passes"')) {
        return [{ id: GATE_PASS_ID, expires_at: '2026-01-01T00:10:00.000Z' }];
      }
      return [];
    },
  });
}

const baseInput = {
  environment: 'production' as const,
  sessionTokenHash: Buffer.alloc(32, 7),
  emailHash: EMAIL_HASH,
  codeHash: CODE_HASH,
  newEmailHash: null,
  newCodeHash: null,
};

describe('Tier A gate opening round trips', () => {
  it('opens a single-code gate in four statements with one combined write CTE', async () => {
    const { tx, statements } = gateTx();
    const result = await openBrowserTierAGatePass(tx, { ...baseInput, action: 'passkey_add' });
    expect(result).toEqual({
      outcome: 'opened',
      gatePassId: GATE_PASS_ID,
      expiresAt: new Date('2026-01-01T00:10:00.000Z'),
    });
    expect(statements).toHaveLength(4);

    const lookup = executes(statements).find(statement =>
      statement.text.includes('with latest as materialized')
    );
    expect(lookup).toBeDefined();
    const lookupText = lookup!.text.toLowerCase();
    expect(lookupText).toContain('for update of c');
    expect(lookupText).toContain("order by case when c.address = 'current' then 0 else 1 end");

    const writes = executes(statements).filter(statement =>
      statement.text.includes('insert into "uts"."gate_passes"')
    );
    expect(writes).toHaveLength(1);
    const writeText = writes[0]!.text.toLowerCase();
    expect(writeText).toContain('with spent as');
    expect(writeText).toContain('update "uts"."email_codes"');
    expect(writeText).toContain('insert into "uts"."gate_passes"');
    expect(writeText).toContain('insert into "uts"."audit_events"');
    expect(writeText).toContain("'gatepassid', pass.id");
    expect(writeText).toContain('jsonb_set');
    expect(writeText).toContain('ai.kilo.uts.gate.passed');
    expect(writes[0]!.params).toContain(CURRENT_CODE_ID);
    expect(
      writes[0]!.params.some(
        param =>
          typeof param === 'string' &&
          param.includes('"action":"passkey_add"') &&
          param.includes('"gateChecks":["recent_sign_in","email_code"]') &&
          param.includes(`"sessionId":"${SESSION_ID}"`)
      )
    ).toBe(true);
    expect(writes[0]!.params).not.toContain(NEW_CODE_ID);
  });

  it('locks both email_change codes in one query and consumes both in the write CTE', async () => {
    const { tx, statements } = gateTx();
    const result = await openBrowserTierAGatePass(tx, {
      ...baseInput,
      action: 'email_change',
      newEmailHash: NEW_EMAIL_HASH,
      newCodeHash: NEW_CODE_HASH,
    });
    expect(result).toEqual({
      outcome: 'opened',
      gatePassId: GATE_PASS_ID,
      expiresAt: new Date('2026-01-01T00:10:00.000Z'),
    });
    expect(statements).toHaveLength(4);
    const lookups = executes(statements).filter(statement =>
      statement.text.includes('with latest as materialized')
    );
    expect(lookups).toHaveLength(1);
    const write = executes(statements).find(statement =>
      statement.text.includes('insert into "uts"."gate_passes"')
    );
    expect(write).toBeDefined();
    expect(write!.params).toContain(CURRENT_CODE_ID);
    expect(write!.params).toContain(NEW_CODE_ID);
    expect(write!.text.toLowerCase()).toContain('= $');
  });

  it('advances only mismatched codes with one batched update and consumes none', async () => {
    const { tx, statements } = gateTx({
      codeRows: codeRows({ newHash: WRONG_HASH }),
    });
    const result = await openBrowserTierAGatePass(tx, {
      ...baseInput,
      action: 'email_change',
      newEmailHash: NEW_EMAIL_HASH,
      newCodeHash: NEW_CODE_HASH,
    });
    expect(result).toEqual({ outcome: 'code_invalid' });
    const codeUpdates = updates(statements).filter(statement => statement.table === 'email_codes');
    expect(codeUpdates).toHaveLength(1);
    expect(codeUpdates[0]!.params).toEqual([NEW_CODE_ID]);
    expect(codeUpdates[0]!.set.status).toContain('exhausted');
    expect(codeUpdates[0]!.set.status).toContain('>= 5');
    expect(codeUpdates[0]!.set.status).toContain('::uts.email_code_status');
    expect(
      executes(statements).some(statement =>
        statement.text.includes('insert into "uts"."gate_passes"')
      )
    ).toBe(false);
  });

  it('batches both mismatched codes into one update', async () => {
    const { tx, statements } = gateTx({
      codeRows: codeRows({ currentHash: WRONG_HASH, newHash: WRONG_HASH }),
    });
    const result = await openBrowserTierAGatePass(tx, {
      ...baseInput,
      action: 'email_change',
      newEmailHash: NEW_EMAIL_HASH,
      newCodeHash: NEW_CODE_HASH,
    });
    expect(result).toEqual({ outcome: 'code_invalid' });
    const codeUpdates = updates(statements).filter(statement => statement.table === 'email_codes');
    expect(codeUpdates).toHaveLength(1);
    expect(codeUpdates[0]!.where).toContain(' in (');
    expect(codeUpdates[0]!.params).toContain(CURRENT_CODE_ID);
    expect(codeUpdates[0]!.params).toContain(NEW_CODE_ID);
  });
});
