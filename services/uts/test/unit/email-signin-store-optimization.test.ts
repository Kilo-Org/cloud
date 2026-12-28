import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { settleEmailStart, startEmail } from '../../src/signin/email/store';
import type * as FlowStoreModule from '../../src/signin/providers/flow-store';
import type * as RateStoreModule from '../../src/signin/rate-store';
import { identityStoreProviderSignIn } from '../../src/signin/providers/store';
import type { StartEmailInput } from '../../src/signin/providers/store';
import type * as StoreEffectsModule from '../../src/signin/store-effects';

const mocks = vi.hoisted(() => ({
  countEmailNetworkStart: vi.fn(),
  accountOfEmail: vi.fn(),
  writeCodeStopNotice: vi.fn(),
  consumeFlow: vi.fn(),
}));

vi.mock('../../src/signin/providers/flow-store', async importOriginal => {
  const actual = await importOriginal<typeof FlowStoreModule>();
  return { ...actual, consumeFlow: mocks.consumeFlow };
});

vi.mock('../../src/signin/rate-store', async importOriginal => {
  const actual = await importOriginal<typeof RateStoreModule>();
  return {
    ...actual,
    countEmailNetworkStart: mocks.countEmailNetworkStart,
    accountOfEmail: mocks.accountOfEmail,
  };
});

vi.mock('../../src/signin/store-effects', async importOriginal => {
  const actual = await importOriginal<typeof StoreEffectsModule>();
  return { ...actual, writeCodeStopNotice: mocks.writeCodeStopNotice };
});

const dialect = new PgDialect();
const HASH = new Uint8Array(32).fill(1);
const LIMIT_HASH = new Uint8Array(32).fill(2);
const LINK_HASH = new Uint8Array(32).fill(3);
const CODE_HASH = new Uint8Array(32).fill(4);
const BINDER_HASH = new Uint8Array(32).fill(5);
const CODE_ID = '00000000-0000-0000-0000-000000000000';
const EXPIRES_AT = '2030-01-01T00:00:00.000Z';

type Statement = { kind: 'execute' | 'select' | 'update'; text: string; params: unknown[] };

type StartRow = {
  with_code: boolean;
  stop_started: boolean;
  capped: boolean;
  id: string | null;
  expires_at: string | null;
};

const storedRow = (overrides: Partial<StartRow> = {}): StartRow => ({
  with_code: true,
  stop_started: false,
  capped: false,
  id: CODE_ID,
  expires_at: EXPIRES_AT,
  ...overrides,
});

function mailboxDb(options: { exists: boolean; row?: StartRow }) {
  const statements: Statement[] = [];
  let created = options.exists;
  const row = options.row ?? storedRow();

  const builder = (kind: 'select' | 'update', fields?: Record<string, unknown>) => {
    const statement: Statement = { kind, text: kind, params: [] };
    const chain = {
      from: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      for: () => chain,
      set: () => chain,
      returning: () => chain,
      then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
        statements.push(statement);
        if (kind === 'select') {
          const isSettled = fields !== undefined && 'createdAt' in fields;
          const rows = isSettled
            ? [{ createdAt: EXPIRES_AT, id: CODE_ID, purpose: 'sign_in' }]
            : fields !== undefined && 'sentInHour' in fields
              ? [
                  {
                    sentInHour: 0,
                    linksInHour: 0,
                    failuresInDay: 0,
                    hourExpired: false,
                    dayExpired: false,
                    stopped: false,
                  },
                ]
              : [{ purpose: 'sign_in' }];
          return Promise.resolve(rows).then(onFulfilled, onRejected);
        }
        return Promise.resolve([]).then(onFulfilled, onRejected);
      },
    };
    return chain;
  };

  const db = {
    select: (fields?: Record<string, unknown>) => builder('select', fields),
    update: () => builder('update'),
    async execute(query: unknown) {
      const { sql: text, params } = dialect.sqlToQuery(query as never);
      statements.push({ kind: 'execute', text, params: [...params] });
      if (
        /insert into "uts"\."email_code_limits"/i.test(text) &&
        /on conflict .*do nothing/i.test(text)
      ) {
        created = true;
        return { rows: [] };
      }
      if (/with locked as materialized/i.test(text)) {
        return { rows: created ? [row] : [] };
      }
      if (/insert into "uts"\."email_codes"/i.test(text)) {
        return { rows: [{ id: CODE_ID, expires_at: EXPIRES_AT }] };
      }
      return { rows: [] };
    },
  };

  return { db: db as unknown as UtsDb, statements };
}

function startInput(overrides: Partial<StartEmailInput> = {}): StartEmailInput {
  return {
    environment: 'development',
    email: 'user@example.com',
    emailHash: HASH,
    sendLimitHash: LIMIT_HASH,
    linkHash: LINK_HASH,
    codeHash: CODE_HASH,
    binderHash: BINDER_HASH,
    returnTo: '/',
    clientIp: '203.0.113.10',
    turnstilePassed: true,
    ...overrides,
  } as StartEmailInput;
}

const expectLimitLock = (text: string) => {
  expect(text).toMatch(/with locked as materialized/i);
  expect(text).toMatch(/for update/i);
  expect(text).toMatch(/update "uts"\."email_code_limits"/i);
  expect(text).toMatch(/insert into "uts"\."email_codes"/i);
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.countEmailNetworkStart.mockResolvedValue({ allowed: true });
  mocks.accountOfEmail.mockResolvedValue(null);
  mocks.writeCodeStopNotice.mockResolvedValue(undefined);
  mocks.consumeFlow.mockResolvedValue(true);
});

describe('startEmail consolidated mailbox statement', () => {
  it('starts a steady-state mailbox in one round trip with the lock and code insert', async () => {
    const { db, statements } = mailboxDb({ exists: true });
    const result = await startEmail(db, startInput());

    expect(result).toEqual({
      outcome: 'stored',
      id: CODE_ID,
      withCode: true,
      expiresAt: new Date(EXPIRES_AT),
    });
    expect(statements).toHaveLength(1);
    expectLimitLock(statements[0].text);
    expect(mocks.writeCodeStopNotice).not.toHaveBeenCalled();
  });

  it('creates a cold-start limit row without overwriting and retries the update', async () => {
    const { db, statements } = mailboxDb({ exists: false });
    const result = await startEmail(db, startInput());

    expect(result).toMatchObject({ outcome: 'stored', id: CODE_ID, withCode: true });
    expect(statements).toHaveLength(3);
    expect(statements[0].text).toMatch(/with locked as materialized/i);
    expect(statements[1].text).toMatch(
      /insert into "uts"\."email_code_limits"\s*\("purpose", "email_hash", "hour_started_at", "day_started_at"\)/i
    );
    expect(statements[1].text).toMatch(/on conflict \("purpose", "email_hash"\) do nothing/i);
    expectLimitLock(statements[2].text);
  });

  it('clamps mailbox_recovery starts to the recovery deadline in one round trip', async () => {
    const { db, statements } = mailboxDb({ exists: true });
    const recoveryDeadline = new Date('2030-01-01T00:05:00.000Z');
    const result = await startEmail(
      db,
      startInput({
        recovery: {
          stateHash: HASH,
          binderHash: BINDER_HASH,
          provider: 'linkedin',
          expiresAt: recoveryDeadline,
          sealed: 'sealed-recovery-token',
        },
      })
    );

    expect(result).toMatchObject({ outcome: 'stored', id: CODE_ID, withCode: true });
    expect(mocks.consumeFlow).toHaveBeenCalledTimes(1);
    expect(statements).toHaveLength(1);
    expect(statements[0].text).toMatch(
      /least\(now\(\) \+ make_interval\(secs => \d+\), \$\d+::timestamptz\)/i
    );
    expect(statements[0].params).toContain('mailbox_recovery');
    expect(statements[0].params).toContain(recoveryDeadline.toISOString());
    expect(statements[0].params).toContain('sealed-recovery-token');
  });

  it('records the code-cap stop and still stores a link-only start', async () => {
    mocks.accountOfEmail.mockResolvedValue({ id: 'acct_1' });
    const { db, statements } = mailboxDb({
      exists: true,
      row: storedRow({ with_code: false, stop_started: true, id: CODE_ID }),
    });

    await expect(startEmail(db, startInput())).resolves.toMatchObject({
      outcome: 'stored',
      withCode: false,
    });
    expect(statements).toHaveLength(1);
    expect(mocks.writeCodeStopNotice).toHaveBeenCalledWith(db, 'development', 'acct_1', 'code_cap');
  });

  it('caps a stopped mailbox that spent its link sends without a code row', async () => {
    mocks.accountOfEmail.mockResolvedValue({ id: 'acct_1' });
    const { db, statements } = mailboxDb({
      exists: true,
      row: storedRow({
        with_code: false,
        stop_started: true,
        capped: true,
        id: null,
        expires_at: null,
      }),
    });

    await expect(startEmail(db, startInput())).resolves.toEqual({ outcome: 'send_limited' });
    expect(statements).toHaveLength(1);
    expect(mocks.writeCodeStopNotice).toHaveBeenCalledTimes(1);
  });

  it('stores a link-only start for an already-stopped mailbox without re-notifying', async () => {
    const { db, statements } = mailboxDb({
      exists: true,
      row: storedRow({ with_code: false, stop_started: false }),
    });

    await expect(startEmail(db, startInput())).resolves.toMatchObject({
      outcome: 'stored',
      withCode: false,
    });
    expect(statements).toHaveLength(1);
    expect(mocks.writeCodeStopNotice).not.toHaveBeenCalled();
  });

  it('leaves the rate-limited network path untouched without consuming recovery flows', async () => {
    mocks.countEmailNetworkStart.mockResolvedValue({ allowed: false, retryAfterSeconds: 42 });
    const { db, statements } = mailboxDb({ exists: true });

    await expect(
      startEmail(
        db,
        startInput({
          recovery: {
            stateHash: HASH,
            binderHash: BINDER_HASH,
            provider: 'linkedin',
            expiresAt: new Date('2030-01-01T00:05:00.000Z'),
            sealed: 'sealed-recovery-token',
          },
        })
      )
    ).resolves.toEqual({
      outcome: 'rate_limited',
      retryAfterSeconds: 42,
    });
    expect(statements).toHaveLength(0);
    expect(mocks.consumeFlow).not.toHaveBeenCalled();
    expect(mocks.accountOfEmail).not.toHaveBeenCalled();
  });
});

describe('settleEmailStart single-statement settlement', () => {
  const settleInput = (delivered: boolean) => ({
    emailHash: HASH,
    sendLimitHash: LIMIT_HASH,
    id: CODE_ID,
    delivered,
  });

  it('exhausts only the undelivered start in one round trip after locking', async () => {
    const { db, statements } = mailboxDb({ exists: true });
    await expect(settleEmailStart(db, settleInput(false))).resolves.toBeUndefined();

    expect(statements).toHaveLength(1);
    const text = statements[0].text;
    expect(text).toMatch(/locked as materialized/i);
    expect(text).toMatch(/for update/i);
    expect(text).toMatch(/update "uts"\."email_codes"/i);
    expect(text).toMatch(/exhausted/i);
    expect(text).toMatch(/is not null/i);
    expect(text).not.toMatch(/settled as/i);
    expect(statements[0].params).toEqual([Buffer.from(LIMIT_HASH), Buffer.from(HASH), CODE_ID]);
  });

  it('supersedes only strictly older pending rows in one round trip when delivered', async () => {
    const { db, statements } = mailboxDb({ exists: true });
    await expect(settleEmailStart(db, settleInput(true))).resolves.toBeUndefined();

    expect(statements).toHaveLength(1);
    const text = statements[0].text;
    expect(text).toMatch(/locked as materialized/i);
    expect(text).toMatch(/for update/i);
    expect(text).toMatch(/settled as/i);
    expect(text).toMatch(/update "uts"\."email_codes"/i);
    expect(text).toMatch(/<\s*\(settled\.created_at/i);
    expect(statements[0].params).toEqual([Buffer.from(LIMIT_HASH), CODE_ID, Buffer.from(HASH)]);
  });

  it('runs the settlement statement through drizzle without a transaction', async () => {
    const { db, statements } = mailboxDb({ exists: true });
    const counts = { drizzle: 0, transactions: 0 };
    const store = {
      drizzle: async (work: (database: unknown) => Promise<unknown>) => {
        counts.drizzle++;
        return await work(db);
      },
      transaction: async (work: (database: unknown) => Promise<unknown>) => {
        counts.transactions++;
        return await work(db);
      },
    } as unknown as IdentityStore;
    const provider = identityStoreProviderSignIn(store, null);

    await expect(provider.settleEmailStart(settleInput(true))).resolves.toBeUndefined();
    expect(counts).toEqual({ drizzle: 1, transactions: 0 });
    expect(statements).toHaveLength(1);
  });
});
