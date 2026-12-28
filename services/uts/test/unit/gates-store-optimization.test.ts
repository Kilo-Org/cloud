import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IdentityStoreError, type UtsDb } from '../../src/db/client';
import { openBrowserTierAGatePass } from '../../src/signin/gates-store';

const mocks = vi.hoisted(() => ({
  liveBrowserSession: vi.fn(),
  auditSessionGateRefusal: vi.fn(),
}));

vi.mock('../../src/signin/passkey/store', () => ({
  liveBrowserSession: mocks.liveBrowserSession,
  auditSessionGateRefusal: mocks.auditSessionGateRefusal,
}));

const testUuid = (digit: string) =>
  `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const ACCOUNT_ID = testUuid('1');
const SESSION_ID = testUuid('2');
const GATE_PASS_ID = testUuid('5');
const EXPIRES_AT = '2030-01-01T00:00:00.000Z';
const HASH = new Uint8Array(32).fill(1);
const CODE_HASH = new Uint8Array(32).fill(2);
const NEW_HASH = new Uint8Array(32).fill(3);
const NEW_CODE_HASH = new Uint8Array(32).fill(4);
const TOKEN_HASH = new Uint8Array(32).fill(5);
const dialect = new PgDialect();

type Statement = {
  kind: 'select' | 'update' | 'execute';
  text: string;
  params: unknown[];
  keys?: string[];
};

type State = {
  checks?: { has_passkey: boolean; has_sso: boolean; method_added: boolean };
  pass?: { valid: boolean; gate_pass_id: string | null; expires_at: string | null };
};

type FakeOptions = {
  provenRecent?: boolean;
  amr?: ('passkey' | 'sso' | 'email_code')[];
  eligible?: boolean;
  state?: State;
};

const session = (options: FakeOptions = {}) => ({
  id: SESSION_ID,
  accountId: ACCOUNT_ID,
  amr: options.amr ?? ['passkey'],
  provenRecent: options.provenRecent ?? true,
});

function fakeDb(options: FakeOptions = {}) {
  const statements: Statement[] = [];
  const state: State = options.state ?? {};

  const thenable = (kind: Statement['kind'], fields?: Record<string, unknown>) => {
    const statement: Statement = {
      kind,
      text: kind === 'select' ? 'select' : kind,
      params: [],
      ...(fields === undefined ? {} : { keys: Object.keys(fields) }),
    };
    const builder = {
      from() {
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
      set() {
        return builder;
      },
      returning() {
        return builder;
      },
      then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
        statements.push(statement);
        return Promise.resolve([]).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  const db = {
    select(fields?: Record<string, unknown>) {
      return thenable('select', fields);
    },
    update() {
      return thenable('update');
    },
    async execute(query: unknown) {
      const { sql: text, params } = dialect.sqlToQuery(query as never);
      statements.push({ kind: 'execute', text, params: [...params] });
      if (/as has_passkey/i.test(text)) {
        return {
          rows: [
            state.checks ?? {
              has_passkey: options.eligible ?? true,
              has_sso: false,
              method_added: false,
            },
          ],
        };
      }
      if (/insert into\s+"uts"\."gate_passes"/i.test(text)) {
        return {
          rows: [
            state.pass ?? {
              valid: true,
              gate_pass_id: GATE_PASS_ID,
              expires_at: EXPIRES_AT,
            },
          ],
        };
      }
      return { rows: [] };
    },
  };

  return { db: db as unknown as UtsDb, statements };
}

const input = (overrides: Record<string, unknown> = {}) => ({
  environment: 'development' as const,
  action: 'email_change' as const,
  emailHash: HASH,
  codeHash: CODE_HASH,
  newEmailHash: NEW_HASH,
  newCodeHash: NEW_CODE_HASH,
  sessionTokenHash: TOKEN_HASH,
  ...overrides,
});

const open = (db: UtsDb, overrides: Record<string, unknown> = {}) =>
  openBrowserTierAGatePass(db, input(overrides) as never);

beforeEach(() => {
  mocks.liveBrowserSession.mockReset().mockResolvedValue(session());
  mocks.auditSessionGateRefusal.mockReset().mockResolvedValue(undefined);
});

describe('Tier A gate pass statement consolidation', () => {
  it.each(['passkey_add', 'email_change'] as const)(
    'opens a %s gate in three round trips with one code/write/audit CTE',
    async action => {
      const { db, statements } = fakeDb({
        state: {
          checks: { has_passkey: true, has_sso: false, method_added: false },
        },
      });
      const result = await open(db, {
        action,
        newEmailHash: action === 'email_change' ? NEW_HASH : null,
        newCodeHash: action === 'email_change' ? NEW_CODE_HASH : null,
      });

      expect(result).toEqual({
        outcome: 'opened',
        gatePassId: GATE_PASS_ID,
        expiresAt: new Date(EXPIRES_AT),
      });
      // One session read (mocked), one eligibility read, and one consolidated CTE statement.
      expect(mocks.liveBrowserSession).toHaveBeenCalledTimes(1);
      expect(statements).toHaveLength(2);
      expect(statements.map(statement => statement.kind)).toEqual(['execute', 'execute']);
      expect(/as has_passkey/i.test(statements[0].text)).toBe(true);

      const cte = statements[1];
      const text = cte.text;
      const lower = text.toLowerCase();
      expect(lower).toMatch(/^\s*with candidates as \(/);
      expect(lower).toContain('select distinct on (c.address) c.id');
      expect(lower).toContain('order by c.id');
      expect(lower).toContain('for update of c');
      expect(text).toContain('{data,attributes,gatePassId}');
      expect(lower).toContain('insert into "uts"."gate_passes"');
      expect(lower).toContain('insert into "uts"."audit_events"');
      expect(lower).toContain("status = 'consumed'");
      expect(lower).toContain('c.attempts + 1');
      expect(lower).toContain("'exhausted'::uts.email_code_status");
      const exhaustion = text.match(/c\.attempts \+ 1 >= \$(\d+)/i);
      expect(exhaustion).not.toBeNull();
      expect(cte.params[Number(exhaustion![1]) - 1]).toBe(5);
      expect(lower).toContain('and not s.valid');
      expect(lower).toContain("l.address = 'current' and not l.current_match");
      expect(lower).toContain('where c.id = l.id and s.valid');
      if (action === 'email_change') {
        expect(lower).toContain("or (l.address = 'new' and not l.new_match)");
        expect(lower).toContain("or (c.address = 'new'");
        expect(lower).not.toContain('(select id from locked');
      } else {
        expect(lower).not.toContain("l.address = 'new' and not l.new_match");
        expect(lower).toContain("(select id from locked where address = 'current')");
      }

      const params = cte.params;
      expect(params).toContain(ACCOUNT_ID);
      expect(params).toContain(SESSION_ID);
      expect(params).toContain(action);
      expect(params).toContainEqual(
        action === 'email_change'
          ? ['recent_sign_in', 'email_code', 'email_code_new']
          : ['recent_sign_in', 'email_code']
      );
      for (const hash of [
        HASH,
        CODE_HASH,
        ...(action === 'email_change' ? [NEW_HASH, NEW_CODE_HASH] : []),
      ]) {
        expect(
          params.some(param => Buffer.isBuffer(param) && param.equals(Buffer.from(hash)))
        ).toBe(true);
      }
      const auditParam = params.find(
        (param): param is string => typeof param === 'string' && param.startsWith('{"specversion"')
      );
      expect(auditParam).toBeDefined();
      const event = JSON.parse(auditParam!) as {
        id: string;
        type: string;
        data: {
          classUid: number;
          activityId: number;
          outcome: string;
          actor: { kind: string; id: string };
          attributes: Record<string, unknown>;
        };
      };
      expect(event).toMatchObject({
        specversion: '1.0',
        type: 'ai.kilo.uts.gate.passed',
        data: {
          classUid: 3001,
          activityId: 99,
          outcome: 'success',
          actor: { kind: 'user', id: ACCOUNT_ID },
          attributes: {
            action,
            tier: 'a',
            gateChecks:
              action === 'email_change'
                ? ['recent_sign_in', 'email_code', 'email_code_new']
                : ['recent_sign_in', 'email_code'],
            sessionId: SESSION_ID,
          },
        },
      });
      expect(event.data.attributes.gatePassId).toBeUndefined();
      expect(params).toContain(event.id);
    }
  );
});

describe('Tier A gate pass refusals and validation', () => {
  it('short-circuits a non-proven-recent session without eligibility or code work', async () => {
    mocks.liveBrowserSession.mockResolvedValue({ ...session(), provenRecent: false });
    const { db, statements } = fakeDb();

    await expect(open(db)).resolves.toEqual({ outcome: 'gate_required' });

    expect(statements).toHaveLength(0);
    expect(mocks.auditSessionGateRefusal).toHaveBeenCalledWith(
      db,
      'development',
      expect.objectContaining({ id: SESSION_ID, accountId: ACCOUNT_ID }),
      'email_change',
      'strongest-method sign-in required'
    );
  });

  it('returns no_session without auditing or executing statements', async () => {
    mocks.liveBrowserSession.mockResolvedValue(undefined);
    const { db, statements } = fakeDb();

    await expect(open(db)).resolves.toEqual({ outcome: 'no_session' });

    expect(statements).toHaveLength(0);
    expect(mocks.auditSessionGateRefusal).not.toHaveBeenCalled();
  });

  it('checks strongest-method eligibility before cooling-off and skips the code CTE', async () => {
    mocks.liveBrowserSession.mockResolvedValue(session({ amr: ['sso'] }));
    const { db, statements } = fakeDb({
      state: { checks: { has_passkey: true, has_sso: true, method_added: true } },
    });

    await expect(open(db)).resolves.toEqual({ outcome: 'gate_required' });

    expect(statements).toHaveLength(1);
    expect(statements[0].text).toMatch(/as has_passkey/i);
    expect(mocks.auditSessionGateRefusal).toHaveBeenCalledWith(
      db,
      'development',
      expect.objectContaining({ id: SESSION_ID }),
      'email_change',
      'strongest-method sign-in required'
    );
  });

  it('returns cooling_off before inspecting email codes', async () => {
    const { db, statements } = fakeDb({
      state: { checks: { has_passkey: true, has_sso: false, method_added: true } },
    });

    await expect(open(db)).resolves.toEqual({ outcome: 'cooling_off' });

    expect(statements).toHaveLength(1);
    expect(statements[0].text).toMatch(/as has_passkey/i);
    expect(mocks.auditSessionGateRefusal).toHaveBeenCalledWith(
      db,
      'development',
      expect.objectContaining({ id: SESSION_ID }),
      'email_change',
      'method added in the last 24 hours'
    );
  });

  it('returns code_invalid when the consolidated statement consumes no codes', async () => {
    const { db, statements } = fakeDb({
      state: {
        checks: { has_passkey: true, has_sso: false, method_added: false },
        pass: { valid: false, gate_pass_id: null, expires_at: null },
      },
    });

    await expect(open(db)).resolves.toEqual({ outcome: 'code_invalid' });

    expect(statements).toHaveLength(2);
    expect(statements[1].text).toContain('{data,attributes,gatePassId}');
    expect(mocks.auditSessionGateRefusal).toHaveBeenCalledWith(
      db,
      'development',
      expect.objectContaining({ id: SESSION_ID }),
      'email_change',
      'email code invalid'
    );
  });

  it.each([
    ['missing required input', { codeHash: null }, '22004'],
    ['an unknown action', { action: 'pat_create' }, '22023'],
    ['email_change without a new code', { newEmailHash: null, newCodeHash: null }, '22023'],
    [
      'a non-email action with new-address fields',
      {
        action: 'passkey_add',
        newEmailHash: NEW_HASH,
        newCodeHash: NEW_CODE_HASH,
      },
      '22023',
    ],
    ['email_change to the same address', { newEmailHash: HASH }, '22023'],
  ])('rejects %s before touching the database', async (_, overrides, sqlState) => {
    const { db, statements } = fakeDb();

    const failure = await open(db, overrides).catch(error => error as IdentityStoreError);

    expect(failure).toBeInstanceOf(IdentityStoreError);
    expect((failure as IdentityStoreError).sqlState).toBe(sqlState);
    expect(statements).toHaveLength(0);
    expect(mocks.liveBrowserSession).not.toHaveBeenCalled();
  });
});
