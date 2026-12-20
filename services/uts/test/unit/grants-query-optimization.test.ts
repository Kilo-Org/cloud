import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { IdentityStoreError, type IdentityStore, type UtsDb } from '../../src/db/client';
import { exchangeCode } from '../../src/grants/codes';
import { grantAuthority } from '../../src/grants/refresh-queries';
import { identityStoreGrants } from '../../src/grants/store';
import type { ExchangeCodeInput } from '../../src/grants/store';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';

type Query = { text: string; params: readonly unknown[] };

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const GRANT_ID = '66666666-6666-4666-8666-666666666666';
const CLIENT_ID = 'kilo-cli';
const CHALLENGE = 'code-challenge';
const JKT = Buffer.alloc(32, 7);

/** Runs the production Drizzle builders over a fake pg client and records every statement. */
function database(respond: (query: Query, index: number) => unknown[] | undefined) {
  const queries: Query[] = [];
  const client = {
    async query(
      config: { text: string; values?: readonly unknown[] } | string,
      params?: readonly unknown[]
    ) {
      const text = typeof config === 'string' ? config : config.text;
      const values = params ?? (typeof config === 'string' ? [] : (config.values ?? []));
      const query = { text, params: values };
      const rows = respond(query, queries.length);
      queries.push(query);
      if (rows === undefined) throw new Error(`Unexpected query: ${text}`);
      return { rows, fields: [], command: 'SELECT', rowCount: rows.length, oid: 0 };
    },
  };
  const db = drizzle({ client: client as unknown as pg.Client }) as unknown as UtsDb;
  return { db, queries };
}

const memberAuthority = (authorityVersion?: number): OrgAuthorityAnswer => ({
  kind: 'not_member',
  ...(authorityVersion === undefined ? {} : { authorityVersion }),
});

describe('grantAuthority query folding', () => {
  it('reads the account status and version fence in one statement', async () => {
    const { db, queries } = database(() => [['active', false]]);

    await grantAuthority(db, ACCOUNT_ID, memberAuthority(7));

    expect(queries).toHaveLength(1);
    expect(queries[0].text).toContain('from "uts"."accounts"');
    expect(queries[0].text).toContain('uts.subject_operations');
    expect(queries[0].text).toContain('source_version');
    expect(queries[0].params).toContain('7');
  });

  it('throws a retryable 40001 error when the account read reports fenced', async () => {
    const { db, queries } = database(() => [['active', true]]);

    const error = await grantAuthority(db, ACCOUNT_ID, memberAuthority(7)).catch(
      (reason: unknown) => reason
    );

    expect(error).toBeInstanceOf(IdentityStoreError);
    expect((error as IdentityStoreError).sqlState).toBe('40001');
    expect((error as IdentityStoreError).failure).toBe('retryable');
    expect(queries).toHaveLength(1);
  });

  it('skips the subject_operations subquery when no authorityVersion was checked', async () => {
    for (const authority of [null, memberAuthority()]) {
      const { db, queries } = database(() => [['active', false]]);

      await grantAuthority(db, ACCOUNT_ID, authority);

      expect(queries).toHaveLength(1);
      expect(queries[0].text).not.toContain('subject_operations');
      expect(queries[0].text).toContain('false');
    }

    const unavailable = database(() => [['active', false]]);
    await expect(
      grantAuthority(unavailable.db, ACCOUNT_ID, { kind: 'unavailable' })
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
    expect(unavailable.queries).toHaveLength(1);
    expect(unavailable.queries[0].text).not.toContain('subject_operations');
    expect(unavailable.queries[0].text).toContain('false');
  });
});

function exchangeInput(): ExchangeCodeInput {
  return {
    environment: 'development',
    codeHash: new Uint8Array(32).fill(3),
    clientId: CLIENT_ID,
    redirectUri: 'http://127.0.0.1:4100/callback',
    codeChallenge: CHALLENGE,
    binding: {
      kind: 'first_party',
      proof: { jkt: JKT, jti: 'jti', iat: 1700000000 },
      clientClass: 'desktop',
      device: {
        label: 'Kilo CLI',
        platform: 'linux',
        clientIp: '192.0.2.10',
        asn: 64500,
        country: 'DE',
        city: 'Berlin',
      },
    },
    grantId: GRANT_ID,
    refreshTokenHash: new Uint8Array(32).fill(4),
    scopes: null,
    resources: null,
  };
}

function exchangeDatabase() {
  return database(query => {
    const text = query.text.toLowerCase();
    if (text.includes('pg_advisory_xact_lock_shared')) return [];
    if (text.includes('for update')) return [];
    if (text.includes('authorization_codes')) return [[ACCOUNT_ID, ORG_ID, null]];
    throw new Error(`Unexpected query: ${query.text}`);
  });
}

function authCodeQueries(queries: Query[]): Query[] {
  return queries.filter(query => query.text.includes('authorization_codes'));
}

describe('exchangeCode prologue and revocation folding', () => {
  it('reuses a prefetched binding without re-reading the code before the subject lock', async () => {
    const { db, queries } = exchangeDatabase();

    const result = await exchangeCode(db, exchangeInput(), null, undefined, {
      accountId: ACCOUNT_ID,
      orgId: ORG_ID,
    });

    expect(result).toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    const codeQueries = authCodeQueries(queries);
    expect(codeQueries).toHaveLength(1);
    const lock = queries.find(query =>
      query.text.toLowerCase().includes('pg_advisory_xact_lock_shared')
    );
    expect(lock).toBeDefined();
    expect(queries.indexOf(lock!)).toBeLessThan(queries.indexOf(codeQueries[0]));
    expect(queries).toHaveLength(2);
  });

  it('folds subjectNotRevoked into the FOR UPDATE query and preserves NOWAIT', async () => {
    const { db, queries } = exchangeDatabase();

    await exchangeCode(db, exchangeInput(), null, undefined, {
      accountId: ACCOUNT_ID,
      orgId: ORG_ID,
    });

    const codeQueries = authCodeQueries(queries);
    expect(codeQueries).toHaveLength(1);
    const text = codeQueries[0].text.toLowerCase();
    expect(text).toContain('revocations');
    expect(text).toContain('subject_cutoff');
    expect(text).toContain('for update');
    expect(text).toContain('nowait');
    expect(queries).toHaveLength(2);
  });

  it('keeps the fallback accountId/orgId lookup for direct callers', async () => {
    const { db, queries } = exchangeDatabase();

    const result = await exchangeCode(db, exchangeInput(), null);

    expect(result).toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    const codeQueries = authCodeQueries(queries);
    expect(codeQueries).toHaveLength(2);
    expect(codeQueries[0].text.toLowerCase()).not.toContain('for update');
    expect(codeQueries[1].text.toLowerCase()).toContain('for update');
  });

  it('locks the approving account and delegated service account before reading the code row', async () => {
    const serviceAccountId = 'bot-sa-00000000-0000-4000-8000-000000000001';
    const { db, queries } = exchangeDatabase();

    const result = await exchangeCode(db, exchangeInput(), null, undefined, {
      accountId: ACCOUNT_ID,
      orgId: ORG_ID,
      serviceAccountId,
    });

    expect(result).toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    const locks = queries.filter(query =>
      query.text.toLowerCase().includes('pg_advisory_xact_lock_shared')
    );
    expect(locks).toHaveLength(2);
    expect(locks.map(lock => lock.params)).toEqual(
      expect.arrayContaining([
        expect.arrayContaining([expect.stringContaining(ACCOUNT_ID)]),
        expect.arrayContaining([expect.stringContaining(serviceAccountId)]),
      ])
    );
    const codeQuery = authCodeQueries(queries)[0];
    expect(queries.indexOf(locks[1]!)).toBeLessThan(queries.indexOf(codeQuery!));
  });
});

describe('identityStoreGrants.exchangeCode prefetch', () => {
  it('skips the transaction when the code binding is absent', async () => {
    const transaction = vi.fn(async () => ({ outcome: 'invalid_grant', feedEntries: [] }));
    const { db, queries } = database(() => []);
    const store = {
      drizzle: async (work: (db: UtsDb) => Promise<unknown>) => work(db),
      transaction,
    } as unknown as IdentityStore;
    const grants = identityStoreGrants(store, { sso: {} } as never);

    const result = await grants.exchangeCode(exchangeInput());

    expect(result).toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    expect(transaction).not.toHaveBeenCalled();
    expect(queries).toHaveLength(1);
  });

  it('passes the prefetched binding to exchangeCode to avoid the duplicate code read', async () => {
    const { db, queries } = database(query => {
      const text = query.text.toLowerCase();
      if (text.includes('pg_advisory_xact_lock_shared')) return [];
      if (text.includes('inner join') && text.includes('authorization_codes'))
        return [[ACCOUNT_ID, null, [], null, null, null]];
      if (text.includes('for update')) return [];
      throw new Error(`Unexpected query: ${query.text}`);
    });
    const store = {
      drizzle: async (work: (db: UtsDb) => Promise<unknown>) => work(db),
      transaction: async (work: (tx: UtsDb) => Promise<unknown>) => work(db),
    } as unknown as IdentityStore;
    const grants = identityStoreGrants(store, { sso: {} } as never);

    const result = await grants.exchangeCode(exchangeInput());

    expect(result).toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    expect(authCodeQueries(queries)).toHaveLength(2);
    expect(queries).toHaveLength(3);
  });
});
