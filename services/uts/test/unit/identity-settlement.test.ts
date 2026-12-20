import { createHash } from 'node:crypto';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createUtsDb } from '../../src/db/client';
import { openBrowserSession, signInWithMethod } from '../../src/signin/identity-settlement';

const ACCOUNT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const METHOD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SESSION = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const AUTH_TIME = new Date('2026-01-02T03:04:05.000Z');
const TOKEN_HASH = new Uint8Array(createHash('sha256').update('session-token').digest());

const NETWORK = { userAgent: 'test', clientIp: null, asn: null, country: null, city: null };
const ENVIRONMENT: 'development' | 'production' = 'development';

type Query = { text: string; values: unknown[] };

type Row = {
  id: string;
  accountId: string;
  status: string;
  email: string;
  workosConnectionId: string | null;
  verifiedEmail: string | null;
  importedAt: string | null;
  recoveryAllowed: boolean;
  touchLastUsedAt: boolean;
};

function settledRow(overrides: Partial<Row> = {}): Row {
  return {
    id: METHOD,
    accountId: ACCOUNT,
    status: 'active',
    email: 'user@example.com',
    workosConnectionId: null,
    verifiedEmail: 'user@example.com',
    importedAt: null,
    recoveryAllowed: true,
    touchLastUsedAt: false,
    ...overrides,
  };
}

function rowAsArray(row: Row): unknown[] {
  return [
    row.id,
    row.accountId,
    row.status,
    row.email,
    row.workosConnectionId,
    row.verifiedEmail,
    row.importedAt,
    row.recoveryAllowed,
    row.touchLastUsedAt,
  ];
}

function fakeDb(
  options: { settled?: Row | null; session?: { id: string; auth_time: Date } | null } = {}
) {
  const queries: Query[] = [];
  const client = {
    query: async (
      input: string | { text: string; values?: unknown[]; rowMode?: string },
      maybeValues?: unknown[]
    ) => {
      const text = typeof input === 'string' ? input : input.text;
      const values = maybeValues ?? (typeof input === 'string' ? [] : [...(input.values ?? [])]);
      queries.push({ text, values });
      let rows: unknown[] = [];
      if (/for no key update/i.test(text) && /from\s+(?:"uts"\.)?"accounts"/i.test(text)) {
        const row = options.settled === undefined ? settledRow() : options.settled;
        rows = row === null ? [] : [rowAsArray(row)];
      } else if (
        /insert into\s+(?:"uts"\.)?"browser_sessions"/i.test(text) &&
        /\bselect\b/i.test(text)
      ) {
        const session =
          options.session === undefined ? { id: SESSION, auth_time: AUTH_TIME } : options.session;
        rows = session === null ? [] : [session];
      } else if (/AS network_key/i.test(text)) {
        rows = [{ known: true, network_key: null }];
      }
      return { rows, fields: [], rowCount: rows.length, command: 'SELECT' };
    },
  };
  return { db: createUtsDb(client as unknown as pg.Client), queries };
}

const sessionInput: {
  environment: 'development' | 'production';
  network: typeof NETWORK;
  sessionTokenHash: Uint8Array;
} = {
  environment: ENVIRONMENT,
  network: NETWORK,
  sessionTokenHash: TOKEN_HASH,
};

describe('openBrowserSession', () => {
  it('creates the session and its history, pruning, and audit in one statement', async () => {
    const { db, queries } = fakeDb();

    const session = await openBrowserSession(db, sessionInput, ACCOUNT, 'email_code', {});

    expect(session.id).toBe(SESSION);
    expect(queries).toHaveLength(1);
    const create = queries[0].text;
    expect(create).toMatch(/with inserted_session as/i);
    expect(create).toMatch(/insert into\s+(?:"uts"\.)?"browser_sessions"/i);
    expect(create).toMatch(/from\s+(?:"uts"\.)?"accounts"\s+as a/i);
    expect(create).toMatch(/not exists/i);
    expect(create).toMatch(/from\s+(?:"uts"\.)?"revocations"\s+as r/i);
    expect(create).toMatch(/revoked_before/i);
    expect(create).toMatch(/baseline as/i);
    expect(create).toMatch(/known_network as/i);
    expect(create).toMatch(/new_notice as/i);
    expect(create).toMatch(/inserted_sign_in as/i);
    expect(create).toMatch(/pruned_sign_ins as/i);
    expect(create).toMatch(/inserted_audit as/i);
    expect(create).toMatch(/offset 49/i);
    expect(create).toMatch(/jsonb_set\([^)]*'\{data,attributes,sessionId\}'/i);
    expect(queries.some(query => /subject_cutoff/i.test(query.text))).toBe(false);
    expect(
      queries.some(
        query =>
          /^\s*select\b/i.test(query.text) && /from\s+(?:"uts"\.)?"accounts"/i.test(query.text)
      )
    ).toBe(false);
  });

  it('gates every data-modifying CTE on inserted_session when the account is revoked', async () => {
    const { db, queries } = fakeDb({ session: null });

    await expect(
      openBrowserSession(db, sessionInput, ACCOUNT, 'email_code', {})
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
    expect(queries).toHaveLength(1);
    const create = queries[0].text;
    expect(create).toMatch(/insert into\s+(?:"uts"\.)?"browser_sessions"/i);
    expect(create).toMatch(/not exists/i);
    expect(create).toMatch(/known_network as \([\s\S]*?cross join inserted_session/i);
    expect(create).toMatch(/new_notice as \([\s\S]*?exists \(select 1 from inserted_session\)/i);
    expect(create).toMatch(/inserted_sign_in as \([\s\S]*?cross join inserted_session/i);
    expect(create).toMatch(
      /pruned_sign_ins as \([\s\S]*?exists \(select 1 from inserted_session\)/i
    );
    expect(create).toMatch(/inserted_audit as \([\s\S]*?from inserted_session/i);
    expect(create).not.toMatch(/touched_method/i);
  });
});

describe('signInWithMethod', () => {
  const settle = async (db: ReturnType<typeof fakeDb>['db']) =>
    signInWithMethod(
      db,
      sessionInput,
      {
        provider: 'email',
        subject: 'user@example.com',
        email: 'user@example.com',
        connectionId: null,
        workosOrganizationId: null,
      },
      'email_code',
      undefined,
      { checkedAccountId: ACCOUNT, checkedDomain: 'example.com', required: false },
      null,
      null
    );

  it('locks accounts then methods and settles in one consolidated CTE statement', async () => {
    const { db, queries } = fakeDb({ settled: settledRow({ touchLastUsedAt: false }) });

    await expect(settle(db)).resolves.toMatchObject({ outcome: 'signed_in' });

    expect(queries).toHaveLength(2);
    const locked = queries[0];
    expect(locked.text).toMatch(/for no key update/i);
    expect(locked.text).toMatch(
      /from\s+(?:"uts"\.)?"accounts"\s+inner join\s+(?:"uts"\.)?"sign_in_methods"/i
    );
    expect(queries[1].text).toMatch(/with inserted_session as/i);
    expect(queries[1].text).toMatch(/insert into\s+(?:"uts"\.)?"browser_sessions"/i);
    expect(queries[1].text).not.toMatch(/touched_method/i);
    expect(queries.some(query => /^\s*update\b/i.test(query.text))).toBe(false);
  });

  it('folds last_used_at refresh into the consolidated sign-in statement', async () => {
    const { db, queries } = fakeDb({ settled: settledRow({ touchLastUsedAt: true }) });

    await expect(settle(db)).resolves.toMatchObject({ outcome: 'signed_in' });

    expect(queries).toHaveLength(2);
    const settledQuery = queries[1];
    expect(settledQuery.text).toMatch(/touched_method as/i);
    expect(settledQuery.text).toMatch(/update\s+(?:"uts"\.)?"sign_in_methods"/i);
    expect(settledQuery.text).toMatch(/set "last_used_at" = now\(\)/i);
    expect(settledQuery.text).toMatch(
      /touched_method as \([\s\S]*?exists \(select 1 from inserted_session\)/i
    );
    expect(settledQuery.values).toContain(METHOD);
    expect(queries.some(query => /^\s*update\b/i.test(query.text))).toBe(false);
  });

  it('refuses an account reset replayed after recovery as link_required', async () => {
    const { db, queries } = fakeDb({
      settled: settledRow({ recoveryAllowed: false }),
    });

    await expect(
      signInWithMethod(
        db,
        { ...sessionInput, recoveryObservedAt: '2026-01-01T00:00:00.000Z' },
        {
          provider: 'email',
          subject: 'user@example.com',
          email: 'user@example.com',
          connectionId: null,
          workosOrganizationId: null,
        },
        'email_code',
        undefined,
        { checkedAccountId: ACCOUNT, checkedDomain: 'example.com', required: false },
        null,
        null
      )
    ).resolves.toEqual({ outcome: 'link_required' });
    expect(queries).toHaveLength(1);
    expect(queries[0].text).toMatch(/revoked_before/i);
  });

  it('returns account_missing in the same single lookup when no method row exists', async () => {
    const { db, queries } = fakeDb({ settled: null });

    await expect(settle(db)).resolves.toEqual({ outcome: 'account_missing' });
    expect(queries).toHaveLength(1);
    expect(queries[0].text).toMatch(/for no key update/i);
  });
});
